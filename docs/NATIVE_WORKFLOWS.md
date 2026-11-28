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

## Audit registered Git worktrees

```sh
lofibot workflow worktree-audit /absolute/path/to/project --base refs/remotes/origin/main
```

Pass the repository or any registered worktree. The base accepts a full Git
commit ID or an exact local branch, tag, or remote-tracking ref. The report
records the resolved commit. A remote-tracking ref uses the value already
present in the local repository.

The JSON report identifies each registered worktree, including its HEAD,
branch, detached state, lock, and Git pruning flag. It checks whether each
HEAD is an ancestor of the pinned base and reports tracked changes,
untracked files, and ignored files. Status uses private Git metadata and
normalizes machine-specific configuration. Status is unknown when Git omits
changes for special index entries, the checkout cannot be inspected, or the
HEAD, worktree mapping, or index changes during inspection.

This is a read-only inventory. Chat usage, pull request state, and cleanup
eligibility are unknown. Review those signals before making a cleanup
decision.
