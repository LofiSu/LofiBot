# Bounded local-text child jobs (M1 / M2 / M9)

`start_job` runs a real, bounded model task in a distinct host-generated child
session. It is not a timer that marks work successful. Its arguments are
`{name, task, inputs?: string[]}`. `spawn_team` accepts an array of
`{name, task, role?, inputs?}` members; role is a label, never a permission.

The child has exactly two tools: `read_file` and `write_file` inside a private
scratch workspace. It has no shell, network, MCP, credentials, persistent-memory
lookup, parent reporting, approval, publishing, subscriptions or delegation.
The empty scratch directory is not seeded with the parent's repository or HOME.
This is a deliberately narrower capability surface, not a claim of generic
OS/process isolation for arbitrary code.

Only an active, canonical, non-speculative parent Worker may create tasks.
Inputs are explicit relative text-file paths read through the parent's EnvPort;
conventional credential/runtime paths, traversal and `.git` are rejected.
The manifest accepts at most 16 paths and 64 KiB total. The optional M9
`maxReadBytes` limit checks size and bounds reads from the same validated file
descriptor, including growth after the initial size check. Text is redacted
before copying it into the scratch workspace.

A child has at most six model steps and 60 seconds. Calls in a response must
have unique IDs; IDs cannot repeat during that child task. At most eight child
jobs per ticket and 32 globally may be active; a ticket may create at most 32
child executions over its lifetime. These bounds do not promise external model
providers will honor cancellation of a request already sent.

The child must finish its model loop with a non-empty summary. Model/tool
errors, forbidden tools, malformed calls and step/time exhaustion are failures,
not success. Successful writes become up to 16 owned text artifacts, capped at
128 KiB total. The parent's `read_job_result({jobId})` checks session and ticket
ownership and returns the actual execution state, summary and text artifacts.
Artifacts include opaque content-bound IDs, relative display paths and byte
lengths; no arbitrary child absolute path is returned as a capability. The
parent must explicitly read/apply the proposal; the child never promotes files
into the parent workspace. Scratch files are discarded after execution; bounded
artifact content remains in the private SQLite state.

M2 stores a version-1 `job_execution` document beside the existing job row. It
contains host-owned session/lease binding, task, input manifest, state, delivery
state and artifacts. Execution state and completion delivery are separate:
stopping a pending notification never rewrites work already completed as if it
had not happened. The existing SQL schema is unchanged; this is a versioned
document protocol, not a new SQL migration.

`stop_job` rejects absent jobs and foreign session/ticket ownership. It revokes
the execution lease and pending completion before cancellation is propagated.
Queued completions recheck cancellation on dequeue and before parent tools.
Parent termination and Runtime shutdown revoke child work; a late model reply
cannot run tools after revocation. A resumed parent may receive a retained
pending completion. A failed or stopped member remains failed/stopped in Team
aggregation; `complete_team` cannot manufacture success for running members.

Recovery never replays an interrupted running child attempt. A live or unknown
owner process is left untouched; only a definite missing process permits an
atomic lease-bound transition to `unknown` with `INTERRUPTED_EXECUTION`. Its
session is settled idle and its private scratch workspace is removed. Cleanup
failures retain `cleanupState: pending` for a later verified retry. Harness scheduling
and Runtime startup discover these obligations even after the parent ticket ends
or delivery is cancelled; cleanup retries never invoke the model or notify the parent. No successful
cleanup is claimed until removal returns. A successful durable receipt can deliver
its pending result without reexecuting the child. Historical timer-only running
rows have no task or executor evidence and become failed with
`LEGACY_EXECUTION_UNAVAILABLE`. Existing historical terminal rows are retained;
their success alone is not proof a real child task ran.

Known secrets are filtered, but arbitrary undiscovered secrets in owner-supplied
text cannot be identified perfectly. Parent input grants, artifact ACLs,
cancellation windows and recovery need independent regression/security review;
interfaces alone are not proof of these guarantees.
