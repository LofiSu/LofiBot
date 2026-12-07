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

## Plan shipping an ordered pull-request stack

```sh
lofibot workflow shipping-plan shipping.json
```

Provide a reviewed, owner-controlled UTF-8 JSON file up to 128 KiB. Use a
real directory path owned by the current user or root. Group- or
world-writable ancestors are rejected except for root-owned sticky
system temporary directories. On macOS, the file and its directories
must have no granting ACL entries. List up to
64 pull requests from bottom to top. Set `dependsOn` to the immediately
preceding PR number, or `null` on the bottom entry. Capture full commit IDs
for main and for each head and base. The plan uses same-repository branches.
For example:

```json
{
  "version": 1,
  "repository": "owner/project",
  "target": { "ref": "refs/heads/main", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  "pullRequests": [
    {
      "number": 42,
      "dependsOn": null,
      "state": "open",
      "draft": false,
      "author": "developer",
      "head": {
        "repository": "owner/project",
        "ref": "refs/heads/feature",
        "sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      },
      "base": {
        "repository": "owner/project",
        "ref": "refs/heads/main",
        "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "ci": {
        "result": "pass",
        "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "evidence": ["ci:313"]
      },
      "verification": {
        "kind": "actual-user-path",
        "verifier": "reviewer",
        "verdict": "pass-with-notes",
        "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "evidence": ["cli-acceptance:313"],
        "notes": "The result is correct. One informational warning remains."
      }
    }
  ]
}
```

Record CI as `pass`, `fail`, or `pending`. The user-path verdict must come
from a verifier other than the author and identify the artifact that records
what the verifier exercised, with at least one evidence ID distinct from CI. Use `pass`, `pass-with-notes`, or `fail`.
Both checks must cover the exact current head and base. Record unavailable
evidence as `null`. A changed head or base requires fresh evidence.

The plan classifies the contiguous verified run, shows its ceiling, and
stops at the first gap. Only the bottom remaining PR can appear as
`nextCandidate`, and its base must be the pinned main commit. A declared
merged prefix must have landed on main. After any merge, capture the updated
main commit, retargeted base, and fresh evidence before planning again.

The JSON output is scoped to `owner-manifest`. By default, the command
classifies the owner’s evidence offline. [Upstream shipping playbook](https://github.com/cursor/plugins/blob/b7b93c36be9bcc36a74db438e0fd385d660bc559/pstack/skills/poteto-mode/playbooks/shipping.md)

```sh
lofibot workflow shipping-plan shipping.json --verify-github
```

This option reads the declared repository, current main commit, and each PR
in the declared merged prefix and contiguous verified run from GitHub.com.
It uses `GH_TOKEN`, then `GITHUB_TOKEN`, or credentials from a local
`gh` login for GitHub.com. GitHub must confirm the same state, draft flag,
author, head and base repositories, branches, and commits. The planner
reads main again after checking the PRs. An unavailable or mismatched
observation produces `github.status: "unknown"` and clears `nextCandidate`.
A plan without a candidate makes no requests even with this option.

`github.status: "confirmed"` covers the observed forge metadata. CI and
user-path verdicts remain owner-supplied evidence. Shipping planning is
read-only, and forge state can change after the observation.
