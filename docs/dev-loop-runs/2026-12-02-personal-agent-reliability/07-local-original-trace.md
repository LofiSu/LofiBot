# Local original JSONL tracing

The requested trace is a single Agent execution with complete original JSON-compatible
model/tool inputs and outputs, full errors, measured model token counts, and causal
parents across process restarts. Existing collector payloads were bounded and
filtered at capture time; rendering those saved values cannot recover the originals.

With tracing enabled, Runtime now writes original-value journals under
`LOFIBOT_HOME/traces` (or explicit `LOFIBOT_TRACE_RAW_DIR`). These local records do
not apply credential filters, text/array/depth clipping, or the collector attribute
limits. Collector export retains its independent behavior. No historical payloads
are fabricated or repaired.

Each writer instance uses a separate append-only JSONL file per trace, preventing
large concurrent writes from different processes interleaving. Start records retain
input snapshots before operations can mutate them; end records retain outputs,
measured usage and error details. The reader merges by trace/span identity, with
end records taking precedence. The single downloaded JSONL contains one merged
line per span and explicit parent IDs. A still-running span remains unfinished.

JSON values are copied through descriptors. Arbitrary getters/toJSON are not run;
accessors, cycles and unsupported values have explicit tagged representations.
Binary values retain base64 contents. Original Error causes, provider response
fields, and thrown JSON objects are retained as `error.original`. Node's known
native lazy stack getter is used only with string data name/message fields and
an unchanged host formatter; custom error accessors are never executed.

File writes are asynchronous and serialized per writer. Collector rejection does
not short-circuit the local flush. Local write failure emits a diagnostic and does
not change the Agent's result. Tracing remains best effort on disk failure or
abrupt termination; torn/malformed saved lines and missing parents mark the read
incomplete. It is not a transactional business-event log.

The viewer accepts `--raw-dir /absolute/path/traces`, prefers these originals over
collector history for the same ID, and serves them without a collector database.
It labels original local JSONL versus collector history. The existing single
colored tree and browser download use the full records; an additional read-only
`GET /api/traces/<trace-id>/jsonl` provides the merged export directly.

Validation before frozen real acceptance: 56 focused tests, typecheck and all-files
lint passed. Independent review identified missing Error fields and unsafe error
property reads; both received failing regressions and fixes, then scoped review
reported no important remaining defect. Full r8 failed desktop timing/cleanup checks under host filesystem load; the
final frozen full r9 passed 2349 tests with68 skipped and no unhandled errors.
Real reminder r4 original-trace scope passed:398 complete spans,24 measured
model calls,245496 tokens, max input47816 characters, same code across restart.
Its business scope remains failed due to a rewritten canceled-ID suffix in the
Router reply. Browser verification confirmed398 inline JSON bodies,24/24 usage
coverage and root fold/unfold restoration.
