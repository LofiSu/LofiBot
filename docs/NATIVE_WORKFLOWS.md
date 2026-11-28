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

Add `--github-repo owner/name` after the base to check open pull requests
on GitHub.com for attached branches. The audit uses `GH_TOKEN`, then
`GITHUB_TOKEN`, or a local `gh` login for GitHub.com. Without this option,
the audit makes no GitHub requests.

An open pull request from the same repository protects its matching branch
even when the remote head has a different commit. An empty, complete result
means there are no open pull requests in the checked repository from that
same-repository branch. Forks and other repositories are outside that
scope. Auth failures, redirects, incomplete responses, and API limits
produce an unknown pull request state. Detached and prunable worktrees
also report unknown.

Add `--rune-usage` to check the selected LofiBot profile’s
`desktop/projects.json` for Rune conversation bindings. Set `LOFIBOT_HOME` to
the profile used by Rune. A binding protects a registered worktree when the
project root is that worktree or a directory inside it. The report omits
conversation IDs and content. Missing, invalid, changing, and unmatched
catalog observations leave usage unknown. A binding records an assignment in
this profile. Conversation activity and pin state require separate evidence.

Both options can be used together. The audit leaves cleanup eligibility unknown.
