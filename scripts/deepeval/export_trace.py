#!/usr/bin/env python3
"""Export LofiBot local trace journals as DeepEval test cases and traces.

Usage:
  python3 -I export_trace.py <raw-trace-dir> <output-dir> [trace-id ...]

Reads the original `<trace-id>-<pid>-<uuid>.jsonl` journals (never modifies them),
merges each span's start/end rows and writes, per trace,
`<trace-id>.deepeval.json` with:
  test_case : an LLMTestCase (input, actual_output, tools_called, token counts)
  trace     : a DeepEval Trace with Agent/LLM/Tool/Base spans
  lofibot   : provenance and deterministic facts that must not be LLM-judged

The raw JSONL stays the source of truth. This export is lossy by design (no
separate start/end rows, no cross-trace links); `lofibot.links` keeps the links.
Traces hold unredacted private data: keep the output local and never upload it.
"""
from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

# Never send usage statistics or upload private traces from an export run.
os.environ.setdefault("DEEPEVAL_TELEMETRY_OPT_OUT", "YES")
os.environ.setdefault("DEEPEVAL_GRPC_LOGGING", "NO")

from deepeval.test_case import LLMTestCase, ToolCall  # noqa: E402
from deepeval.tracing.types import (  # noqa: E402
    AgentSpan, BaseSpan, LlmSpan, ToolSpan, Trace, TraceSpanStatus,
)

JOURNAL = re.compile(r"^([a-f0-9]{32})-\d+-[a-f0-9-]{36}\.jsonl$")
ID32 = re.compile(r"^[a-f0-9]{32}$")


def epoch(value: str | None) -> float | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def decode(value):
    """Tool and model payloads are often JSON text; keep other strings verbatim."""
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def read_journals(directory: Path, trace_id: str) -> list[dict]:
    rows: list[dict] = []
    for name in sorted(os.listdir(directory)):
        match = JOURNAL.match(name)
        if not match or match.group(1) != trace_id:
            continue
        path = directory / name
        if path.is_symlink():
            continue  # never follow journal symlinks
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue  # a crash can leave a partial final line
                if row.get("trace_id") == trace_id and row.get("span_id"):
                    rows.append(row)
    return rows


def merge(rows: list[dict]) -> list[dict]:
    """One record per span, in journal order, with start input and end output."""
    spans: dict[str, dict] = {}
    for row in rows:
        span = spans.setdefault(row["span_id"], {"order": len(spans), "attributes": {}})
        for key in ("parent_span_id", "name", "kind", "project", "start_time", "links"):
            if row.get(key) is not None:
                span[key] = row[key]
        span["attributes"].update(row.get("attributes") or {})
        if row["phase"] == "start":
            span["input"] = row.get("input")
            span["seen_start"] = True
        else:
            span["output"] = row.get("output")
            span["end_time"] = row.get("end_time")
            span["status"] = row.get("status")
            if row.get("error") is not None:
                span["error"] = row["error"]
    return sorted(spans.items(), key=lambda item: (item[1].get("start_time", ""), item[1]["order"]))


def error_text(span: dict) -> str | None:
    if span.get("status") != "ERROR":
        return None
    error = span.get("error")
    attrs = span["attributes"]
    if isinstance(error, dict):
        error = error.get("message") or json.dumps(error, ensure_ascii=False)
    return str(error or attrs.get("error.message") or "ERROR (no reason recorded)")


def status_of(span: dict) -> TraceSpanStatus:
    if span.get("status") == "ERROR":
        return TraceSpanStatus.ERRORED
    if not span.get("end_time"):
        return TraceSpanStatus.IN_PROGRESS
    return TraceSpanStatus.SUCCESS


def tool_names(model_input) -> list[str]:
    tools = (decode(model_input) or {}).get("tools") if isinstance(decode(model_input), dict) else None
    names = []
    for tool in tools or []:
        name = tool.get("name") if isinstance(tool, dict) else tool
        if isinstance(name, str):
            names.append(name)
    return names


def build(trace_id: str, rows: list[dict]) -> dict:
    merged = merge(rows)
    if not merged:
        raise SystemExit(f"no journal rows for trace {trace_id}")
    by_id = {span_id: span for span_id, span in merged}
    spans: dict[str, BaseSpan] = {}
    tools_called: list[ToolCall] = []
    in_tokens = out_tokens = 0
    recorded_models = unrecorded_models = 0
    for span_id, span in merged:
        name, attrs = span.get("name", "unknown"), span["attributes"]
        common = dict(
            uuid=span_id, trace_uuid=trace_id, parent_uuid=span.get("parent_span_id"),
            start_time=epoch(span.get("start_time")) or 0.0, end_time=epoch(span.get("end_time")),
            status=status_of(span), input=decode(span.get("input")), output=decode(span.get("output")),
            error=error_text(span), metadata={"lofibot.event": name, **{k: v for k, v in attrs.items() if k != "openinference.span.kind"}},
        )
        if name == "model.complete":
            prompt, completion = attrs.get("llm.token_count.prompt"), attrs.get("llm.token_count.completion")
            usage = (decode(span.get("output")) or {}).get("usage") if isinstance(decode(span.get("output")), dict) else None
            if isinstance(usage, dict):
                prompt = prompt if prompt is not None else usage.get("prompt_tokens", usage.get("inputTokens"))
                completion = completion if completion is not None else usage.get("completion_tokens", usage.get("outputTokens"))
            if isinstance(prompt, int) and isinstance(completion, int):
                in_tokens += prompt; out_tokens += completion; recorded_models += 1
            else:
                unrecorded_models += 1
            # DeepEval reloads every nested span as BaseSpan, dropping typed fields; keep them in metadata too.
            common["metadata"].update({"lofibot.span_type": "llm", "lofibot.model": attrs.get("llm.model_name"),
                                       "lofibot.input_tokens": prompt, "lofibot.output_tokens": completion})
            node: BaseSpan = LlmSpan(name=attrs.get("llm.model_name") or name, model=attrs.get("llm.model_name"),
                                     input_token_count=prompt if isinstance(prompt, int) else None,
                                     output_token_count=completion if isinstance(completion, int) else None, **common)
        elif name == "tool.invoke":
            tool = attrs.get("tool.name") or name
            args = decode(span.get("input"))
            common["metadata"]["lofibot.span_type"] = "tool"
            node = ToolSpan(name=tool, **common)
            tools_called.append(ToolCall(name=tool, input_parameters=args if isinstance(args, dict) else {"input": args},
                                         output=decode(span.get("output")) if span.get("status") != "ERROR" else {"error": error_text(span)}))
        elif name == "agent.turn":
            role = attrs.get("lofibot.role") or "agent"
            common["metadata"]["lofibot.span_type"] = "agent"
            model_inputs = [s for _, s in merged if s.get("name") == "model.complete" and s.get("parent_span_id") == span_id]
            node = AgentSpan(name=f"{role}.turn", available_tools=tool_names(model_inputs[0].get("input")) if model_inputs else [], **common)
        else:
            common["metadata"]["lofibot.span_type"] = "event"
            node = BaseSpan(name=name, **common)
        spans[span_id] = node
    roots = []
    for span_id, node in spans.items():
        parent = spans.get(node.parent_uuid) if node.parent_uuid else None
        (parent.children if parent else roots).append(node)

    accept = next((s for _, s in merged if s.get("name") == "inbox.accept"), None)
    prompt = (decode(accept.get("input")) or {}).get("text") if accept and isinstance(decode(accept.get("input")), dict) else None
    prompt = prompt or next((decode(s.get("input")).get("text") for _, s in merged
                             if isinstance(decode(s.get("input")), dict) and decode(s.get("input")).get("text")), "")
    replies = [call for call in tools_called if call.name == "reply_user" and isinstance(call.input_parameters, dict)]
    final_output = replies[-1].input_parameters.get("text", "") if replies else ""
    start = min(epoch(s.get("start_time")) or 0.0 for _, s in merged)
    ends = [epoch(s.get("end_time")) for _, s in merged if s.get("end_time")]
    any_open = any(not s.get("end_time") for _, s in merged)
    errored = [s for _, s in merged if s.get("status") == "ERROR"]
    trace = Trace(
        uuid=trace_id, root_spans=roots, status=TraceSpanStatus.ERRORED if errored else TraceSpanStatus.IN_PROGRESS if any_open else TraceSpanStatus.SUCCESS,
        start_time=start, end_time=max(ends) if ends and not any_open else None, name=(prompt or "LofiBot trace")[:90],
        input=prompt, output=final_output or None, tools_called=tools_called, metadata={"project": merged[0][1].get("project")},
    )
    test_case = LLMTestCase(
        input=prompt or "(no owner request recorded)", actual_output=final_output, tools_called=tools_called,
        input_token_count=in_tokens if recorded_models else None, output_token_count=out_tokens if recorded_models else None,
        completion_time=(max(ends) - start) if ends and not any_open else None, name=trace.name,
        metadata={"trace_id": trace_id, "model_calls": recorded_models + unrecorded_models, "model_calls_with_usage": recorded_models},
    )
    ticket_ended = any(s.get("name") == "domain.ticket.ended" for _, s in merged)
    return {
        "test_case": test_case.model_dump(mode="json", by_alias=True, exclude_none=True),
        # snake_case is the only spelling DeepEval's Trace accepts when loading JSON back.
        "trace": trace.model_dump(mode="json", by_alias=False, exclude={"metrics"}, exclude_none=True),
        "lofibot": {
            "trace_id": trace_id, "span_count": len(merged), "error_count": len(errored),
            "first_error": error_text(errored[0]) if errored else None,
            "ticket_ended": ticket_ended, "owner_reply_sent": bool(replies),
            "usage_complete": unrecorded_models == 0,
            "links": [link for _, s in merged for link in s.get("links") or []],
            "note": "Deterministic facts above must be asserted in code, not scored by an LLM judge.",
        },
    }


def verify(result: dict) -> None:
    """Fail loudly unless DeepEval itself can load what we wrote."""
    LLMTestCase.model_validate(result["test_case"])
    loaded = Trace.model_validate(result["trace"])
    count = lambda span: 1 + sum(count(child) for child in span.children)
    if sum(count(root) for root in loaded.root_spans) != result["lofibot"]["span_count"]:
        raise SystemExit("DeepEval reloaded a different number of spans than were exported")


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__)
        return 2
    source, target = Path(argv[1]).resolve(), Path(argv[2]).resolve()
    if not source.is_dir():
        print(f"not a directory: {source}", file=sys.stderr)
        return 2
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    ids = argv[3:] or sorted({m.group(1) for n in os.listdir(source) if (m := JOURNAL.match(n))})
    for trace_id in ids:
        if not ID32.match(trace_id):
            print(f"invalid trace id: {trace_id}", file=sys.stderr)
            return 2
        result = build(trace_id, read_journals(source, trace_id))
        verify(result)
        out = target / f"{trace_id}.deepeval.json"
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(result, handle, ensure_ascii=False, indent=2)
        meta = result["lofibot"]
        print(f"{trace_id} spans={meta['span_count']} errors={meta['error_count']} tools={len(result['test_case'].get('toolsCalled', []))} -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
