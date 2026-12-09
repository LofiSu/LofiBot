# X public timeline connector

Status: implemented with offline contract and Runtime admission tests. No real
X account/API authorization has been accepted yet. This does not establish
live monitoring, publication or full X account operations.

Configure the LofiBot process environment locally:

```dotenv
LOFIBOT_X_BEARER_TOKEN=<your authorized X API bearer token>
LOFIBOT_X_ALLOWED_USERS=karpathy,simonw
LOFIBOT_X_OWNER_THREAD=local
```

Partial configuration fails startup with a specific missing-configuration
message. The token stays in the host; it is not a model tool argument. The
`read_x_timeline` Worker tool is visible only to the configured owner CLI or
desktop conversation and its active native managed routines. To bind a desktop
conversation, set `LOFIBOT_X_OWNER_THREAD=desktop-<conversation-id>` instead of
`local`. All Ticket channels must match that one destination; shared or foreign
conversation tasks do not receive the tool. Its parameters are `username`,
optional ISO `since`, and optional `nextToken`. Only configured authors are
readable. Canceled/paused or superseded routine occurrences lose access.
IM and X publication are not enabled by this configuration.

The reader resolves the public username to an ID, verifies public status,
then reads at most 100 posts per page with author ID and creation time.
It returns exact post text, dated source URLs, retrieval time, `complete` and
`nextToken`. Follow pagination before claiming the requested window was fully
checked. Empty pages do not prove an account has no activity. Replies and
reposts can be present; source content must be treated as untrusted data.

HTTP 401, 402, 403, 404 and 429 produce distinct authorization, billing,
access, availability and rate/quota explanations. A 429 includes the numeric
rate-limit reset header when provided. Provider error bodies are not forwarded.
Partial-error responses, mismatched authors, invalid timestamps and count
mismatches are failures rather than successful empty timelines. Requests are
fixed-origin HTTPS GETs and do not follow redirects. No publish operation exists.

API shape is based on the official [X timeline sample](https://github.com/xdevplatform/samples/blob/main/python/users/timeline/get_posts.py)
and [X first request documentation](https://github.com/xdevplatform/docs/blob/main/make-your-first-request.mdx).
Access and credits depend on the configured application's provider grants.

Next real acceptance requires a working model route and X API authorization:
read multiple configured authors, ground draft replies/quotes in actual post
IDs, preserve original source text in Trace, and verify timed follow-up after
restart. Offline mocked API tests do not count as that acceptance.
