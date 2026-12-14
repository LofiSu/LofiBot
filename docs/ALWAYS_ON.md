# Operating Always On

Run `lofibot serve` for the persistent owner inbox and timer scheduler. CLI and
desktop chat can submit an event while that process is busy. The resident
worker claims the queued event on its next pulse. Foreground chat and
approval commands use their own ticket or thread and leave startup recovery
to the serving process.

## Check state

`lofibot health` reports the Always On queue and timer state without message
contents or credentials. The `alwaysOn` field includes the queued and failed
event counts, the oldest queued readiness timestamp, active runs and their
oldest start time, pending follow-ups, the next timer, open approval holds,
and deliveries with uncertain outcomes. Timestamps are Unix milliseconds.
Older databases may report the field as unavailable until upgrade.

## Drain for maintenance

1. Run `lofibot always-on pause` to block new claims across processes. Events
   can still be accepted, and the current run can finish.
2. Check `lofibot health` until the number of active runs reaches zero. Inspect
   approval holds and uncertain deliveries before deciding whether to proceed.
3. Stop the serving processes before moving or backing up the state. Run
   `lofibot backup --out <file>` while those processes are stopped.
4. Restart a build that supports the database schema. Run
   `lofibot always-on resume` to let the resident worker claim queued events.

## Rollback

Keep a separate pre-upgrade backup. An older binary may reject a database that
has already migrated. For a rollback that preserves post-upgrade events, use
a rollback build that supports the current schema and retains the inbox and
timer records. Keep the upgraded database or its backup until pending events,
approval decisions, and uncertain deliveries have been reconciled. Restore a
pre-upgrade backup to a separate home for recovery or comparison. Changes made
after that backup will remain in the upgraded database.

Review uncertain deliveries against the provider before resolving them. Use
the existing effect-scoped recovery commands described in [Approvals](APPROVALS.md).
