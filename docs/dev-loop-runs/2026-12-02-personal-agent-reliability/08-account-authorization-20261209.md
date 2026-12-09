# Account authorization checkpoint — December 9

Owner explicitly requested configuring LofiBot X, Gmail and Calendar access.
No successful authorization or production connector enablement is claimed.

## Google

Inspected the existing browser session's Google Auth Platform. The selected
project is InfoMatrix (`infomatrix-479806`), with an existing unrelated Web
OAuth client. It was not modified or reused. Attempting the client creation
page was redirected to Google's mandatory MFA gate. The page explicitly
requires enabling account two-step verification before Cloud access continues.
Account security changes require the owner's participation.

Checked standard local gcloud/gogcli/gws credential locations: no usable
client/refresh-token files were present. Actual LofiBot state has no connector
configuration. Existing chat connector grants are not runtime credentials.

After the owner completes MFA: create or select an explicitly appropriate
LofiBot Desktop OAuth client, enable Gmail and Calendar APIs as required,
perform PKCE consent for Gmail read-only and Calendar read-only, persist the
resulting credential outside Git with restrictive permissions, then verify
token refresh and minimal account reads. Do not activate background wake or
claim access before the credentials and recipient are verified.

## X

The browser reaches `https://console.x.com/onboarding`, requiring developer
enrollment. A truthful personal-assistant use-case description was filled.
During this work the user changed the account name and selected agreement
and marketing checkboxes in the browser. Those checkbox states alone are not
chat confirmation to submit the legal agreement. Submit is enabled but was
not clicked. Explicit confirmation to accept and submit was requested and is
still pending.

After confirmed submission: inspect whether an app already exists, prepare a
dedicated LofiBot app if needed, obtain the authorized public-read credential,
store it locally without exposing it in chat/logs, configure fixed authors and
one owner conversation, and verify a real timeline request. App-only tokens
support public reads; user publishing requires a separate user-context flow.
No API purchase, billing activation, publishing permission or post was made.

## Completion evidence required

- Google token refresh succeeds with the intended read scopes.
- Gmail and Calendar return authenticated minimal responses for the intended
  account, with no private message content forwarded to the model gateway.
- X reads the configured public author with original dates and URLs; provider
  access/billing failures remain explicit if encountered.
- Runtime configuration points to the saved credentials and tools are visible
  only in the intended owner conversation.
- Then run model-driven tasks once the separate WorkBuddy quota blocker is
  resolved. Credential configuration is not equivalent to task completion.
