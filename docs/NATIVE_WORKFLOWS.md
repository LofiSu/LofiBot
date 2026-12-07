# Native repair workflows

Place an owner-controlled `native-bug-fix.json` in the state directory selected
by `LOFIBOT_HOME`. The profile authorizes a fixed repository, a full Git
baseline commit, and a verification command. An optional implementation command
receives the task as one argument and must commit its changes inside its
isolated checkout.

```json
{
  "id": "project",
  "source": "/absolute/path/to/project",
  "baseline": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "verification": {
    "argv": ["/absolute/path/to/verify", "regression"],
    "environmentRevision": "fixture-v1",
    "expectedFailure": 1
  },
  "implementation": {
    "argv": ["/absolute/path/to/implement"],
    "timeoutMs": 120000
  }
}
```

Protect the configuration and commands with owner-only write permissions. Run
`lofibot workflow bug-fix project "repair the list behavior"`. If another
process owns the Inbox, the CLI queues the request for a resident
`lofibot serve` instance with the same profile.

The verifier runs the configured command at the baseline and at the
candidate in separate read-only Git snapshots. It requires the configured
failure at the baseline and a successful exit at the candidate with the
same tool and environment identity. The candidate remains available in local
artifact storage. The source checkout keeps its original files and refs.

View progress with `lofibot receipt <ticketId>`. A repair without an
implementation adapter waits after baseline verification. An interrupted
implementation with an unknown result waits for reconciliation, since another
implementation attempt could duplicate its effect.

## Finite state verification

`lofibot workflow statechart <model.json>` checks a versioned finite state
model locally and renders its Mermaid diagram. Declare all state names,
the initial state, optional terminal states, and transitions with `from`,
`event` and `to` fields. Optional `mustReach` states need at least one
path from the initial state. Optional `mustAvoid` states must have no such
path. A reachable nonterminal state with no outgoing transition is a
deadlock. Set `mustTerminate` to `true` to reject reachable cycles as
well. A cycle fails this property even when it also has an exit, because
the model does not impose fairness on event selection. Its counterexample
includes a path to the cycle and the transitions that can repeat.

```json
{
  "version": 1,
  "initial": "queued",
  "states": ["queued", "running", "done"],
  "terminal": ["done"],
  "transitions": [
    {"from": "queued", "event": "claim", "to": "running"},
    {"from": "running", "event": "finish", "to": "done"}
  ],
  "mustReach": ["done"]
}
```

The result includes a SHA-256 digest of the input bytes. Exit status 1
indicates invalid input or a failed property. Model checks concern the
declared transitions and can be rerun using the same file.

Add `--trace <trace.json>` to compare recorded transitions with the same
model. The trace is a version 1 JSON object with a `transitions` array of
the same shape and an optional `completed` boolean. Comparison starts at
the model’s initial state. The result identifies the first discontinuity
or undeclared transition. A completed trace must end at a terminal state.
Partial traces can end at any reachable state.

Use `lofibot workflow step-trace <ticket-id> <step-id>` to export the saved
attempt history for one step. The trace starts at `ready` and emits a
`claim` into `running` for each attempt, then its recorded outcome using
`wait`, `succeed`, `fail`, `cancel`, or `expire`. The export marks a trace
complete only if the last attempt and current step agree on a terminal
outcome. State changes outside the attempt ledger, such as pause or a
cancellation before any claim, are outside this projection.

Use `lofibot workflow statechart <model.json> --step <ticket-id> <step-id>`
to check the persisted attempts directly. The result includes the selected
Ticket and step and the same trace digest as an explicit export.
