# Exact report delivery

Real reminder r4 executed its timer correctly but failed business acceptance:
the Worker supplied full timer IDs, while a second Router model rewrote one
canceled-ID suffix and abbreviated others. Existing fallback only checked that
some reply existed, so it did not detect corrupt content. Channel rendering also
silently truncated long reports at word limits.

The report gate decides whether owner-ready text may surface. For trusted Worker
report dispatches, preserve that approved text rather than asking another model
to rewrite it. The Router's existing tool permissions and shard ownership remain
the authority for delivery. Model/message text cannot supply host dispatch metadata.
Ordinary conversation turns keep their existing model and presentation behavior.

Gate approval and a pending report-delivery record commit in one transaction.
Report call identity includes its bound assignment and persisted host model-response identity, so provider call IDs may be reused across responses or follow-ups without confusing deliveries. Assignment validation and gate evaluation share one immediate transaction. The Router's reply tool loads the
original text from that record; reply/outbox rows and the enqueued marker commit
atomically. An interrupted process can recover the report even after its work
Ticket ended. Recovery queues only pending records under the existing startup
ownership claim. Human pause holds the report, resume retries pending delivery,
and a human stop suppresses it. Enqueued is deliberately distinct from a real
external delivery receipt.

Approved reports bypass chat word clipping and bubble splitting; their full
IDs, links, values and paragraphs survive. Desktop presentation emits one
already-authorized original preview without another model request. The pending
marker and owner state are checked before presentation and again before the
atomic reply commit. The original report stays in resident history so subsequent
Router turns can use it without resending it.

Regression scope: exact content, gate-held silence, durable pending state,
dispatch replay deduplication, new-Runtime recovery of an ended Ticket, transaction
rollback after reply creation, pause/resume, human stop, 350-line report tail,
and zero-model single desktop preview. Independent review found the clipping and
preview issues above; both received failing regressions, fixes and re-review.
126 focused tests, typecheck and all-files lint passed before frozen full/live
acceptance. Existing desktop/resident tests passed after their report fixtures
were moved to the approved Worker draft rather than a Router rewrite.

Also corrected local Trace task-request extraction: JSON-encoded inbox payloads
now use the same nested-envelope parser as collector history, preserving the
complete owner request instead of showing a missing-request label.

Full r10 failed two obsolete Router-rewrite expectations; they were updated while retaining owner-shard and single-result checks. Full r11 passed:233 files passed/6 skipped;2361 tests passed/68 skipped, no failures. Final typecheck and all-files lint passed (662 files, zero violations).

Real reminder r5 passed strict one-shot/local-receipt acceptance: trace aba5683cf5ccf21c67a3be7336941549,320 spans,24 measured model calls,278781 tokens,2319ms start lateness. Full active/canceled IDs and approved text survived actual delivery; both launches used the same frozen source. This run predates the later provider-call-identity correction, whose separate real-Harness regressions and full r11 cover it.

Real X r3 used the final frozen source across two processes: trace7d44cbd81d3b8df720ec7681c9ad39e8,594 spans,29 measured model calls,454705 tokens,2225ms start lateness. It produced6 drafts in3 categories and delivered approved text unchanged. Follow-up recorded an existing blog summary edit internally without repeating the owner notification. Overall PARTIAL: live X unavailable, no account publication/daily3 originals+20 interactions acceptance. Actual persistent memory index was read and injected, but no separate full profile-note read was observed; cross-Worker correction/recall is not proved. The first manual-view-only verifier result is preserved alongside the refined index-specific review.

The uniform local viewer reads privately saved originals from the ignored native checkout directory .lofibot-trace-review on port8772. Repair-before/after reminder and X originals are available there with merged exports; originals and verifier evidence remain in their private evidence directories. The broader
historical-task goal, account connectors, recurrence, market correctness and
stable artifact delivery are not completed by this change.
