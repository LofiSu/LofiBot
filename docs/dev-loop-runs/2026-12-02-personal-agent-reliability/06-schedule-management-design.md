# Task-local reminder management

The full user goal authorizes autonomous implementation. This vertical slice implements historical reminder listing, cancellation and time/instruction correction before adding recurrence. No new global scheduler or outward authority is introduced.

Alternatives: editing routines.json requires restart and mixes owner configuration with task mutations; a separate scheduler duplicates queues. Prefer existing task-scoped SQLite follow-ups and the current inbox dispatcher.

Interface: manage_follow_up(action=list|cancel|update, ticketId?, id?, due_at?, instruction?). Workers may affect only their own ticket; Routers must own the ticket's existing shard. Watchdog and restricted profiles receive no write capability. New deadlines retain existing one-minute/30-day bounds. Update is atomic: cancel the old unclaimed occurrence and persist a new immutable occurrence, or roll back both. Return actual IDs, times and states.

A cancellation may suppress a pending timer or an enqueued but unclaimed event. It cannot claim to undo already claimed work. The dispatcher rechecks the committed timer state before starting a queued event. Unknown timer IDs and cross-ticket calls fail without mutation. Trace records committed cancel/new schedule and suppressed stale events.

Tests: scope separation; idempotent cancellation; unclaimed queued cancellation; claimed-work refusal; replacement atomicity and invalid-date rollback; dispatcher does not run canceled events; current one-shot and real restart regressions remain green.

Recurrence, exchange-calendar scheduling and account connectors remain subsequent slices, not covered by this design.
