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

## Benny Slack intake

Set `LOFIBOT_BENNY_SLACK_PORT`, `LOFIBOT_BENNY_SLACK_SIGNING_SECRET`,
`LOFIBOT_BENNY_SLACK_APP_ID`, `LOFIBOT_BENNY_SLACK_WORKSPACE`,
`LOFIBOT_BENNY_SLACK_CHANNELS` (comma-separated IDs), and
`LOFIBOT_BENNY_PROJECT`. Then run `lofibot serve`.

The listener binds only to loopback at `/benny/slack/events`. Forward the
configured Slack app's events to that endpoint from your trusted proxy,
preserving the raw request body and Slack signature headers. Signed
messages from the configured workspace, app, and channels are recorded
in local SQLite. Repeated deliveries and follow-ups share the report ID
of the original Slack thread. The listener logs that ID without the
message text.

To classify incoming reports through the durable owner Inbox, set
`LOFIBOT_BENNY_AUTO_TRIAGE=1` and `LOFIBOT_BENNY_MODEL_BASE` to the
resolved direct provider base for your configured model. Only the
redacted root report is sent to that endpoint. Benny rejects HTTP
redirects, limits model response bodies to 64 KiB, and supplies no model
tools. The Inbox keeps the original
model, credential, and Slack routing across retries. The stored fingerprint
contains no plaintext credential. Rotating the provider key holds existing
queued reports for owner reconciliation, even when the endpoint and model
stay the same. Restore the previous authorized configuration to resume
those queued requests, or explicitly classify a report with the owner CLI;
an explicit classification ends the held request. A request still held after
24 hours fails and logs the `lofibot benny triage` command for that report.

Run `lofibot benny triage <reportId>` to classify an existing report
under the current Slack and model configuration or read its saved
classification. A saved classification can be read without a model.
