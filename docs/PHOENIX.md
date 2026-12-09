# Local model and tool debugging with Phoenix

LofiBot can export M1 Harness turns, model requests and tool calls to a local
[Arize Phoenix](https://github.com/Arize-ai/phoenix) instance. Tracing is opt-in.
It uses a private OpenTelemetry provider and OTLP HTTP **protobuf**, which
Phoenix accepts at `/v1/traces`. It does not change your model endpoint.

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

Intake assessment and policy classification are not traced. If intake ignores a
prompt, no Harness turn runs and no model/tool trace is created. Check the CLI
disposition or task/status panel first when a command produces no trace.

Open <http://127.0.0.1:6006>, select project **lofibot**, and inspect a trace:

```text
agent.turn (CHAIN, session.id, lofibot.ticket_id, lofibot.assignment_id, role)
├─ model.complete (LLM, model name, input messages/tool definitions, output)
├─ tool.bash (TOOL, registered tool name/call ID, arguments, result, outcome)
└─ model.complete
```

The receiver defaults to `http://127.0.0.1:6006/v1/traces`. To use a different
local port, set `LOFIBOT_TRACE_ENDPOINT=http://127.0.0.1:PORT/v1/traces`.
Only HTTP loopback URLs with that exact path and without credentials, query or
fragment are accepted. Other settings disable tracing. Set
`LOFIBOT_TRACE_ENABLED=0` (or unset it) to disable tracing entirely.

The runtime redactor runs before capture. Sensitive object keys (including
passwords, tokens, cookies, authorization and error/stack fields) are masked;
JSON embedded in message/tool text is also inspected. Binary/image fields and
data URLs are omitted. Errors appear as **ERROR** status without raw exception
messages or stacks. Credential filtering is best-effort: arbitrary secrets in
ordinary prose cannot all be recognized. Local traces can still contain private
conversation and tool data; inspect them locally as intended.

Capture is bounded: at most 256 visited values, depth 8, 64 children per
container, 4,096 characters per string and 16,384 per JSON payload. Oversized
JSON/text is omitted or represented by a valid JSON truncation envelope.
JavaScript enumerates the object's own key names; only the first 64 selected
string properties have their descriptors read, with accessors omitted. The model
receives the original request and tools retain their original results; these
limits apply only to tracing.

The executor records host-driven invocations as well as model-driven ones.
Tool and model spans carry the originating turn and step identifiers when
available. `lofibot.outcome` distinguishes `model_failed`, `execution_failed`,
`unknown`, `approval_wait`, `paused`, `budget_exhausted` and normal completion.
A completed model turn is not evidence that the domain Ticket succeeded.
Nonzero shell exit codes are execution failures even when the handler returned
normally. A receipt failure after an action returns is `OUTCOME_UNKNOWN`;
verify the action before retrying it.

Each model span has a separate bounded tool manifest, count and omitted count,
so a long message history does not consume the manifest budget. Its
`capturedSchemaDigest` hashes the redacted schema preview, not the full schema;
it is diagnostic information, not a catalog authorization/version token.
The tool result wrapper preserves text while binary and secret filtering
continues to apply. Large manifests explicitly report omitted entries.

Tracing initialization reports controlled states/reasons through Runtime logs.
An unavailable exporter does not prevent execution; initialized does not prove
that a collector received or persisted a span. Export timeout/failure is
reported separately. Raw exception messages and stacks remain omitted.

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
- Only local Harness `complete` requests and its tool calls are covered in
  this first integration. Intake assessment, policy classification, visible preview
  streaming, background memory work, remote agents and Outbox delivery are not traced.
  Use the existing status panel for delivery state.

Tracing is an execution viewer, not a breakpoint debugger or replay system.
