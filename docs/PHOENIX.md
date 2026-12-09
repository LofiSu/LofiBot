# Local Agent traces and optional Phoenix export

LofiBot can export M1 Harness turns, model requests and tool calls to a local
[Arize Phoenix](https://github.com/Arize-ai/phoenix) instance. Tracing is opt-in.
It uses a private OpenTelemetry provider and OTLP HTTP **protobuf**, which
Phoenix accepts at `/v1/traces`. It does not change your model endpoint.

The local Trace panel reads original JSONL directly, including full model/tool
inputs, outputs, errors and measured token usage. Start it against the Agent
home used for your task:

```bash
pnpm trace:ui --raw-dir /absolute/path/to/agent-home/traces
```

Open <http://127.0.0.1:8768>. Phoenix need not be running for local originals.
On a remote development host behind an authenticated preview proxy, bind explicitly with
`--host 0.0.0.0 --allow-remote`. Without `--allow-remote` the panel refuses non-loopback
binds. Remote mode still serves GET only and rejects cross-site reads, but local originals
are unredacted: never expose the port publicly.

The task list hides runtime bookkeeping traces (idle inbox claims and queue runs with no
owner request); tick 显示后台记录 to include them. Raw start/end JSONL for a step is
fetched only when its JSONL toggle is opened; responses are gzip-compressed.
The panel uses one colored execution tree, supports folding and inline JSON,
and downloads one merged JSONL per execution. The read-only export is also
available at `/api/traces/<trace-id>/jsonl`. Older collector-only records remain
available and are labeled separately; previously clipped data cannot be recovered.

When `LOFIBOT_TRACE_ENABLED=1`, Runtime writes original journals to
`LOFIBOT_HOME/traces`; `LOFIBOT_TRACE_RAW_DIR` selects another directory. Each
writer has its own append-only file so large concurrent writes cannot interleave.
The panel joins them by trace/span ID, including across process restarts.
Local originals are unfiltered and are not limited by collector text/array sizes.
They preserve the actual JSON-compatible values presented to tracing; they cannot
restore anything a business tool already omitted before returning its result.
Accessors/cycles/unsupported values use explicit tagged representations rather
than running arbitrary getters or `toJSON`. Local files are private to the OS
user by default. Local writes are asynchronous; a write failure reports a
diagnostic without failing the task. Abrupt termination or disk failure can
still leave incomplete records, which are not evidence of a successful task.

## Start a persistent local Phoenix

Python 3.12 and [uv](https://docs.astral.sh/uv/) are needed for this setup.
Run in a terminal:

```bash
umask 077
uv venv --python 3.12 "$HOME/.local/share/lofibot-phoenix/venv"
uv pip install --python "$HOME/.local/share/lofibot-phoenix/venv/bin/python" 'arize-phoenix==22.1.0'
PHOENIX_WORKING_DIR="$HOME/.local/share/lofibot-phoenix/data" \
PHOENIX_HOST=127.0.0.1 PHOENIX_PORT=6006 \
PHOENIX_TELEMETRY_ENABLED=false PHOENIX_ALLOW_EXTERNAL_RESOURCES=false \
PHOENIX_DISABLE_MODEL_COST_AUTO_UPDATE=true PHOENIX_DISABLE_AGENT_ASSISTANT=true \
"$HOME/.local/share/lofibot-phoenix/venv/bin/phoenix" serve
```

The SQLite database lives in the working directory and survives restarting
Phoenix. Version 22.1.0 defaults to authentication disabled when binding to
loopback. Keep `PHOENIX_HOST=127.0.0.1`; this local setup does not configure
remote access. See the official [deployment documentation](https://arize.com/docs/phoenix/self-hosting)
for alternative installations and authentication.

## Trace an Agent task

From your current LofiBot checkout, retain your normal model configuration and
point `LOFIBOT_HOME` at the Agent state you want to debug:

```bash
LOFIBOT_TRACE_ENABLED=1 pnpm lofibot chat "请列出当前任务及其状态"
# Or enable tracing on the resident process that handles your real messages:
LOFIBOT_TRACE_ENABLED=1 pnpm lofibot serve --imessage
```

An ignored prompt may have only intake/assessment events and no Harness model
turn. Check the recorded disposition before treating that as a model failure.

Open <http://127.0.0.1:6006>, select project **lofibot**, and inspect a trace:

```text
agent.turn (CHAIN, session.id, lofibot.ticket_id, lofibot.assignment_id, role)
├─ model.complete (LLM, model name, input messages/tool definitions, output)
├─ tool.invoke (TOOL, tool name/call ID, arguments, result)
└─ model.complete
```

The receiver defaults to `http://127.0.0.1:6006/v1/traces`. To use a different
local port, set `LOFIBOT_TRACE_ENDPOINT=http://127.0.0.1:PORT/v1/traces`.
Only HTTP loopback URLs with that exact path and without credentials, query or
fragment are accepted. Other settings disable tracing. Set
`LOFIBOT_TRACE_ENABLED=0` (or unset it) to disable tracing entirely.

For the optional collector export, the runtime redactor runs before capture.
Sensitive object keys (including
passwords, tokens, cookies, authorization and error/stack fields) are masked;
JSON embedded in message/tool text is also inspected. Binary/image fields and
data URLs are omitted. Error type, message and stack are exported through explicit
diagnostic attributes with credential filtering. Credential filtering is best-effort: arbitrary secrets in
ordinary prose cannot all be recognized. Local traces can still contain private
conversation and tool data; inspect them locally as intended.

Collector capture is bounded: at most 256 visited values, depth 8, 64 children per
container, 4,096 characters per string and 16,384 per JSON payload. Oversized
JSON/text is omitted or represented by a valid JSON truncation envelope.
JavaScript enumerates the object's own key names; only the first 64 selected
string properties have their descriptors read, with accessors omitted. The model
receives the original request and tools retain their original results; these
limits apply only to the collector copy, not the original local JSONL.

## When traces do not appear

- Enable tracing on the process actually running the task and restart that
  process after changing its environment.
- Check that Phoenix is listening on the configured port. Its UI and OTLP HTTP
  receiver use the same port. An OpenAI-compatible model gateway is separate.
- Unset `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS`.
  This local integration disables tracing when ambient exporter auth headers
  exist, rather than forwarding credentials to the local receiver.
- Trace export is best-effort, not an execution receipt. The queue holds 256
  spans; batches contain at most 32. Export runs asynchronously every second,
  has a one-second timeout, and drops spans when full or export fails. No task retry
  or collector-health dependency is added to Agent execution. Normal runtime
  shutdown gives export up to 1.2 seconds; forced termination can lose traces.
- Local traces also cover instrumented inbox, timer, recovery, memory and Outbox
  events. An Outbox receipt proves that delivery adapter's result, not business
  acceptance. Do not infer remote-agent or visible-preview coverage from local
  Harness `complete` spans.

Tracing is an execution viewer, not a breakpoint debugger or replay system.

## Export traces for DeepEval

`scripts/deepeval/export_trace.py` converts the original local journals into
[DeepEval](https://deepeval.com) objects. It needs Python 3.10+ with `deepeval`
installed in a separate virtualenv; LofiBot itself does not depend on it.

```bash
python3 -m venv ~/.local/share/lofibot-deepeval && ~/.local/share/lofibot-deepeval/bin/pip install deepeval
~/.local/share/lofibot-deepeval/bin/python -I scripts/deepeval/export_trace.py \
  /absolute/path/to/agent-home/traces /absolute/path/to/output [trace-id ...]
```

Each `<trace-id>.deepeval.json` holds an `LLMTestCase` (`test_case`, camelCase),
a DeepEval `Trace` (`trace`, snake_case, the only spelling DeepEval can load back)
and `lofibot` facts. Every file is reloaded through DeepEval's own models before
it is written. The raw JSONL stays the source of truth: the export has no separate
start/end rows, and DeepEval reloads nested spans as `BaseSpan`, so span type,
model and token counts are repeated in each span's `metadata`.

Rules for using it:

- Telemetry is disabled by the script. Do not upload exports to Confident AI:
  local traces are unredacted private data.
- Lifecycle acceptance (single execution after restart, due wakeups, delivery
  receipts, artifacts, source links) is asserted in code from `lofibot` facts and
  the journals, never scored by an LLM judge. Use LLM metrics only for report quality.
- `ToolCorrectnessMetric` at its default threshold passes when only some expected
  tools ran (2 of 3 scores 0.67). Use `threshold=1.0` for required tools.
- `LOFIBOT_DEEPEVAL_PYTHON=<python> pnpm test test/deepeval-export.test.ts`
  runs the export regression; it is skipped when the variable is unset.
