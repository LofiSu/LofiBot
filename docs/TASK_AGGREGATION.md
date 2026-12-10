# Task aggregation, v1: deterministic keys, create and link

Messages arrive from many sources (chat, mail, work items, WeCom, GitHub). Deciding which of
them are one task, which are related, and which are unrelated is the hard part. v1 does the part
that can be done **exactly**, and deliberately leaves the rest alone.

## Model

- A **trigger** is an immutable incoming event from any source.
- A **ticket** is a unit of work that means something to the owner.
- A **link** says two tickets are about the same subject. It never changes either ticket.

Merging stays what it was: a message on a thread that has a live subscribed ticket goes into that
ticket. v1 adds nothing that merges. When a message starts a **new** ticket, v1 additionally
records which earlier tickets it is related to. A wrong link costs a line of context and is one
command to remove; a wrong merge loses information.

## What counts as the same subject

Only exact, stable identifiers. No similarity, no model.

| Key | Where it comes from | Example |
| --- | --- | --- |
| Adapter key | `Trigger.keys`, set by a channel adapter that knows the real identifier | `mid:<message-id>`, `workitem:ACME-42`, `wecom:<conversation>` |
| GitHub issue / PR / discussion | URL or `owner/repo#N` in the text | `https://github.com/A/B/pull/285/files` and `A/B#285` are both `gh:a/b#285` |
| Link | any other URL in the text, normalized (host lower-cased, `www.` / fragment / tracking parameters / default port / trailing slash removed, query sorted) | `url:example.com/docs/page?a=1` |
| Mail identity | `Message-ID`, `In-Reply-To`, `References` headers in the text | `mid:abc@mail.example.com` |

Deliberately **not** used:

- a URL with credentials in it, or a query parameter that looks like a secret (`token`, `signature`,
  `code`, `auth`, ...): it is skipped entirely, and nothing derived from it is stored;
- a bare site (`https://example.com/`), a host without a dot, non-http links;
- plain chat thread ids: every message in a conversation shares one, which would link everything.

## Guardrails

- **Hubs:** a key already shared by more than 8 tickets (a project home page, a dashboard everyone
  opens) is not a signal and stops linking.
- **Cap:** a new ticket is linked to at most the 5 most recent matches.
- **Privacy:** the index stores a hash of each key, never the URL. A Worker sees only
  `ticket:<id>` in `refs=`; reading that ticket is still access-checked by `read_object`. An
  external Agent CLI is told id, title, state and the matched key of each related ticket, and
  nothing from their contents.
- **Failure isolation:** if linking fails, the ticket is still created.

## Where you see it

- `lofibot related <ticket>`: the related tickets, their state, whether the link was automatic or
  manual, and the key that matched.
- `lofibot link <a> <b>` / `lofibot unlink <a> <b>`: correct a missed or wrong relation. An unlink
  is kept (not deleted) so the correction is auditable; the owner can link the pair again.
- The Router's and a built-in Worker's `refs=` line contains `ticket:<id>` for each related ticket.
- An Agent CLI Worker's task prompt has a **Related earlier tasks** block.

## For adapter authors

To make a source participate, put its real identifiers in `Trigger.keys` as `kind:value`
(kind 2 to 25 letters, digits, `_` or `-`; value without whitespace, at most 200 characters; at
most 24 keys; the kind is lower-cased). Malformed entries are dropped. For a mail adapter that is
the message's own id plus the ids it replies to or references; for a work-item system the item id;
for WeCom the conversation id. Nothing else is needed.

## What v1 does not do

- **No automatic merging** and no fuzzy matching. Two messages about the same thing in different
  words are not related unless they share an identifier.
- **Only a ticket's first messages are indexed.** Links are computed when a ticket is created from
  the triggers that created it. A link or mail id that appears in a *later* follow-up on that ticket
  is not added. Use `lofibot link` for those.
- **No mail, WeCom or work-item adapters exist yet**, so only keys found in message text and keys
  set by future adapters are used today. A message that merely forwards a mail without its headers
  carries no mail identity.
- **No view that groups tasks.** Links are queried per ticket; there is no cross-source overview,
  daily summary or "everything about X" page.
- **Evaluation:** there is no labelled set of "same / related / unrelated" pairs yet, so precision
  and recall are unmeasured. The conservative rules are chosen to make false links rare, not
  measured to be.

## Next steps, in order of value

1. Index follow-up messages added to an existing ticket.
2. Mail and work-item adapters that fill `Trigger.keys`.
3. A labelled set of pairs from real history, and DeepEval cases to measure link precision.
4. Only then: model-suggested links for the fuzzy middle, shown as suggestions for the owner to
   accept, never applied automatically.
