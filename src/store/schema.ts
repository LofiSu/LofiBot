import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../shared/errors.ts'

/** SQLite document store plus the side tables the demo must reopen after restart. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS id_seq (
  prefix TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS spills (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spill_grants (
  spill_id TEXT NOT NULL,
  grantee TEXT NOT NULL,
  PRIMARY KEY (spill_id, grantee)
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  ticket_id TEXT,
  status TEXT NOT NULL,
  heartbeat TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  reply_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread TEXT NOT NULL,
  target TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  external_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE TABLE IF NOT EXISTS subscriptions (
  thread_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (thread_key, ticket_id)
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`

/** The schema version this build writes and understands. */
export const WORKFLOW_SCHEMA_VERSION = 14
export const WORKFLOW_WAKE_SCHEMA_VERSION = 15
export const WORKFLOW_GRAPH_SCHEMA_VERSION = 16
export const WORKFLOW_REPLAY_SCHEMA_VERSION = 17
export const LATEST_SCHEMA_VERSION = WORKFLOW_REPLAY_SCHEMA_VERSION

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
`

export interface StoreMigration {
  readonly version: number
  up(db: DatabaseSync): void
}

function ensureColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (rows.some(row => row.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
}

/**
 * Ordered schema migrations. Version 1 is the original `SCHEMA`; version 2
 * adds the outbox columns that earlier builds created with `ensureColumn`;
 * version 3 adds the durable lifecycle-event log, version 4 adds spill refs,
 * versions 5 and 6 add the publish-approval admission ledger and its durable
 * observation columns, version 7 indexes per-Ticket receipt lookups, and
 * version 8 indexes scoped transcript pagination.
 * Add new steps here and bump `LATEST_SCHEMA_VERSION`; never edit an applied
 * step in place.
 */
export const MIGRATIONS: readonly StoreMigration[] = [
  {
    version: 1,
    up: db => db.exec(SCHEMA),
  },
  {
    version: 2,
    up: db => {
      ensureColumn(db, 'outbox', 'idempotency_key', 'TEXT')
      ensureColumn(db, 'outbox', 'attempts', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn(db, 'outbox', 'next_attempt_at', 'TEXT')
    },
  },
  {
    version: 3,
    // The lifecycle event shape stays `{ kind, payload }` in memory. `at` is
    // write-time metadata stored alongside it, not an event field.
    up: db => db.exec(`
CREATE TABLE IF NOT EXISTS lifecycle_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL
);
`),
  },
  {
    version: 4,
    // Chain of Recall: each spill carries typed next-hop refs. Existing rows
    // keep an empty ref list; the body and grants are untouched.
    up: db => ensureColumn(db, 'spills', 'refs', "TEXT NOT NULL DEFAULT '[]'"),
  },
  {
    version: 5,
    // A publish approval is admitted at most once. Rows are durable tombstones:
    // failures never release them because an external push may have happened.
    up: db => db.exec(`
CREATE TABLE IF NOT EXISTS publish_approval_admissions (
  ticket_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  admitted_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, approval_id)
);
`),
  },
  {
    version: 6,
    // Add durable outcome evidence without inferring facts for consumed v5 rows.
    // Existing rows receive only the explicit legacy marker; binding/result stay NULL.
    up: db => {
      ensureColumn(db, 'publish_approval_admissions', 'binding_json', 'TEXT')
      ensureColumn(db, 'publish_approval_admissions', 'observation_state', "TEXT NOT NULL DEFAULT 'legacy_unrecorded'")
      ensureColumn(db, 'publish_approval_admissions', 'result_json', 'TEXT')
      ensureColumn(db, 'publish_approval_admissions', 'observed_at', 'TEXT')
    },
  },
  {
    version: 7,
    // Receipt queries are scoped by Ticket; these indexes keep them efficient
    // without loading unrelated reply/outbox payloads into memory.
    up: db => db.exec(`
CREATE INDEX IF NOT EXISTS replies_ticket_id_idx ON replies(ticket_id);
CREATE INDEX IF NOT EXISTS outbox_ticket_id_idx ON outbox(ticket_id);
`),
  },
  {
    version: 8,
    up: db => db.exec(
      'CREATE INDEX IF NOT EXISTS messages_session_id_idx ON messages(session_id, id)',
    ),
  },
  {
    version: 9,
    up: db => db.exec(`
CREATE TABLE inbox_runs (
  id INTEGER PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX inbox_runs_active ON inbox_runs(inbox_id) WHERE finished_at IS NULL;
CREATE TABLE inbox_events (
  id INTEGER PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  source TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  route TEXT NOT NULL,
  payload TEXT NOT NULL,
  ready_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  failed_at INTEGER,
  run_id INTEGER REFERENCES inbox_runs(id),
  UNIQUE (inbox_id, source, source_event_id)
);
CREATE INDEX inbox_events_pending ON inbox_events(inbox_id, ready_at, id) WHERE run_id IS NULL AND failed_at IS NULL;
CREATE INDEX inbox_events_run ON inbox_events(run_id) WHERE run_id IS NOT NULL;
`),
  },
  {
    version: 10,
    up: db => db.exec(`
CREATE TABLE timers (
  kind TEXT NOT NULL CHECK (kind IN ('follow-up', 'routine')),
  scope_id TEXT NOT NULL,
  id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  instruction TEXT NOT NULL DEFAULT '',
  spec TEXT,
  last_run_at INTEGER,
  check_after INTEGER,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'fired', 'canceled')),
  PRIMARY KEY (kind, scope_id, id)
);
CREATE INDEX timers_follow_up_due ON timers(due_at, scope_id, id)
  WHERE kind = 'follow-up' AND state = 'pending';
`),
  },
  {
    version: 11,
    up: db => db.exec(`
CREATE TABLE inbox_run_events (
  run_id INTEGER NOT NULL REFERENCES inbox_runs(id),
  event_id INTEGER NOT NULL REFERENCES inbox_events(id),
  PRIMARY KEY (run_id, event_id)
);
CREATE INDEX inbox_run_events_by_event ON inbox_run_events(event_id, run_id);
INSERT INTO inbox_run_events(run_id, event_id)
SELECT run_id, id FROM inbox_events WHERE run_id IS NOT NULL;
CREATE TABLE inbox_run_sessions (
  run_id INTEGER NOT NULL REFERENCES inbox_runs(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  PRIMARY KEY (run_id, session_id)
);
CREATE TABLE inbox_run_jobs (
  run_id INTEGER NOT NULL REFERENCES inbox_runs(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  PRIMARY KEY (run_id, job_id)
);
`),
  },
  {
    version: 12,
    up: db => ensureColumn(db, 'outbox', 'sending_pid', 'INTEGER'),
  },
  {
    version: 13,
    up: db => {
      ensureColumn(db, 'inbox_events', 'payload_digest', 'TEXT')
      ensureColumn(db, 'inbox_events', 'spool_spill_id', 'TEXT')
      const terminal = db.prepare(`
        SELECT e.id, e.payload FROM inbox_events e
        LEFT JOIN inbox_runs r ON r.id = e.run_id
        WHERE e.failed_at IS NOT NULL OR r.finished_at IS NOT NULL
      `).iterate() as Iterable<{ id: number; payload: string }>
      const prune = db.prepare("UPDATE inbox_events SET payload_digest = ?, payload = '' WHERE id = ?")
      for (const row of terminal) {
        prune.run(createHash('sha256').update(row.payload).digest('hex'), row.id)
      }
    },
  },
  {
    version: WORKFLOW_SCHEMA_VERSION,
    up: db => db.exec(`
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_version INTEGER NOT NULL,
  target_revision TEXT NOT NULL,
  input TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  max_attempts INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','paused','succeeded','failed','cancelled')),
  reason TEXT,
  UNIQUE(owner_id, source, event_id)
);
CREATE TABLE workflow_steps (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','ready','running','waiting','succeeded','failed','cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  reason TEXT,
  PRIMARY KEY(run_id, id),
  UNIQUE(run_id, position)
);
CREATE TABLE workflow_attempts (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  target_revision TEXT NOT NULL,
  executor TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','waiting','succeeded','failed','cancelled','expired')),
  finished_at INTEGER,
  reason TEXT,
  evidence TEXT,
  PRIMARY KEY(run_id, step_id, attempt),
  FOREIGN KEY(run_id, step_id) REFERENCES workflow_steps(run_id, id)
);
CREATE UNIQUE INDEX workflow_step_running_attempt_idx
  ON workflow_attempts(run_id, step_id) WHERE status = 'running';
`),
  },
  {
    version: WORKFLOW_WAKE_SCHEMA_VERSION,
    up: db => db.exec(`
ALTER TABLE workflow_runs ADD COLUMN max_polls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_steps ADD COLUMN poll_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_steps ADD COLUMN next_wake_at INTEGER;
CREATE INDEX workflow_steps_next_wake_idx ON workflow_steps(next_wake_at) WHERE next_wake_at IS NOT NULL;
`),
  },
  {
    version: WORKFLOW_GRAPH_SCHEMA_VERSION,
    up: db => db.exec(`
ALTER TABLE workflow_runs ADD COLUMN max_parallel INTEGER NOT NULL DEFAULT 1 CHECK(max_parallel BETWEEN 1 AND 64);
CREATE TABLE workflow_step_dependencies (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  dependency_id TEXT NOT NULL CHECK(dependency_id <> step_id),
  PRIMARY KEY(run_id, step_id, dependency_id),
  FOREIGN KEY(run_id, step_id) REFERENCES workflow_steps(run_id, id),
  FOREIGN KEY(run_id, dependency_id) REFERENCES workflow_steps(run_id, id)
);
INSERT INTO workflow_step_dependencies(run_id, step_id, dependency_id)
SELECT step.run_id, step.id, prior.id FROM workflow_steps step
JOIN workflow_steps prior ON prior.run_id = step.run_id AND prior.position = step.position - 1;
`),
  },
  {
    version: WORKFLOW_REPLAY_SCHEMA_VERSION,
    up: db => db.exec(`
ALTER TABLE workflow_attempts ADD COLUMN replayable INTEGER NOT NULL DEFAULT 1 CHECK(replayable IN (0, 1));
UPDATE workflow_attempts AS attempt SET replayable = 0 WHERE EXISTS (
  SELECT 1 FROM workflow_runs run WHERE run.id = attempt.run_id AND
    (run.workflow_id = 'swarm' OR (attempt.step_id = 'implement'
      AND run.workflow_id IN ('bug-fix', 'feature', 'refactor', 'perf-issue')))
);
`),
  },
]

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(name) as { name: string } | undefined
  return row !== undefined
}

function readSchemaLedgerVersion(db: DatabaseSync): number {
  if (!tableExists(db, 'schema_migrations')) return 0
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as { version: unknown }[]
  let current = 0
  for (const row of rows) {
    if (typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1) {
      throw new UserError('database schema ledger contains an invalid version')
    }
    current = Math.max(current, row.version)
  }
  return current
}

/**
 * Bring `db` to `latest` inside one serialized transaction.
 *
 * - A fresh database runs every migration starting at version 1.
 * - A legacy or partially-created database (no `schema_migrations` ledger)
 *   runs every migration too; `SCHEMA` uses `CREATE TABLE IF NOT EXISTS`, so
 *   existing tables and rows are left alone while missing tables are filled in.
 * - A database recorded above `latest` fails closed before any write.
 *
 * Migration list versions must be unique. Openers serialize on
 * `BEGIN IMMEDIATE` and re-read the ledger inside the transaction, so two
 * processes opening the same fresh database cannot both apply version 1.
 * On any migration failure the whole transaction rolls back, so the database
 * stays at its previous version.
 */
export function migrate(
  db: DatabaseSync,
  migrations: readonly StoreMigration[] = MIGRATIONS,
  latest: number = LATEST_SCHEMA_VERSION,
): number {
  const ordered = [...migrations].sort((left, right) => left.version - right.version)
  for (let index = 0; index < ordered.length; index += 1) {
    const migration = ordered[index]
    if (migration.version < 1) {
      throw new UserError(`invalid schema migration version ${migration.version}`)
    }
    if (migration.version > latest) {
      throw new UserError(
        `schema migration version ${migration.version} is newer than supported version ${latest}`,
      )
    }
    const previous = ordered[index - 1]
    if (previous && previous.version === migration.version) {
      throw new UserError(`duplicate schema migration version ${migration.version}`)
    }
  }

  // Wait for a concurrent opener before any read or write, then fail closed
  // before taking a write lock so a newer database is untouched.
  db.exec('PRAGMA busy_timeout = 5000')
  if (tableExists(db, 'schema_migrations')) {
    const known = readSchemaLedgerVersion(db)
    if (known > latest) throw newerVersionError(known, latest)
    if (known >= latest) return known
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    // Re-read inside the write transaction: another opener may have applied
    // migrations while this connection waited for the lock.
    db.exec(SCHEMA_MIGRATIONS_DDL)
    const current = readSchemaLedgerVersion(db)
    if (current > latest) throw newerVersionError(current, latest)

    const pending = ordered.filter(migration => migration.version > current)
    if (pending.length === 0) {
      db.exec('COMMIT')
      return current
    }

    const record = db.prepare(
      'INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)',
    )
    let applied = current
    for (const migration of pending) {
      migration.up(db)
      record.run(migration.version, new Date().toISOString())
      applied = migration.version
    }
    db.exec('COMMIT')
    return applied
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The transaction may already be closed.
    }
    throw error
  }
}

function newerVersionError(current: number, latest: number): UserError {
  return new UserError(
    `database schema version ${current} is newer than this build supports (${latest}); ` +
    'upgrade lofibot before opening this store',
  )
}
