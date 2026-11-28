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

## Create an owner skill

```sh
lofibot skills create release-check --description "Check a release before publishing." \
  "Summarize the release candidate, test status, and any remaining follow-ups."
```

Pass the Markdown body as one quoted argument. The command writes a canonical
`SKILL.md` under `$LOFIBOT_HOME/skills/<id>/` with the supplied name,
description, and body. It applies skill validation before publishing the file
and returns the validation report and digest. A package with the same ID
remains intact. Use `lofibot skills try` to exercise the generated skill.
Authoring commands share a private lock in the owner home. Direct filesystem
edits should run separately from authoring commands. An interruption before
publication leaves the package ID available for a retry. It can leave a hidden
staging directory under `skills/`.

## Validate an owner skill

Use `lofibot skills validate <id>` before trying a new or changed skill.
The command checks that frontmatter `name` matches the skill directory,
that a description and body are present, and that single-line inline Markdown links
to local files resolve within the owner skills directory. It checks linked
`SKILL.md` files for a valid name and description. Remote links are not
fetched. Results include a SHA-256 digest and any structural issues.

Use `lofibot skills try <id> --expect <text> <task>` for a fresh text-only
trial of a validated skill. Set `LOFIBOT_SKILL_MODEL_BASE` to explicitly
authorize the configured model endpoint. The request sends the selected
skill body and task. It has no tools or prior chat history. The expected
text stays local and is compared after trimming leading and trailing
whitespace. The result includes the skill digest and actual response.
