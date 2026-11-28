import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const PRIVATE_HOME = '.lofibot-inbox-runtime'
const owners = new WeakMap<InboxOwnership, 'available' | 'bound' | 'finished'>()

export interface InboxOwnership {
  readonly home: string
  readonly instanceId: string
  close(): void
}

export function inboxExecutionHome(home: string): string {
  return join(home, PRIVATE_HOME)
}

/** Reserve the execution home for the explicit consumer, including through aliases. */
export function assertInboxRuntimeOwnership(home: string, owner?: InboxOwnership): void {
  let physical = resolve(home)
  try { physical = realpathSync(home) } catch { /* The Runtime can create a new ordinary home. */ }
  const reserved = basename(resolve(home)) === PRIVATE_HOME || basename(physical) === PRIVATE_HOME
  if (!reserved && !owner) return
  if (!owner || !owners.has(owner) || owner.home !== physical) {
    throw new Error('private Inbox Runtime requires active Inbox ownership')
  }
}

/** Consume the handle once and return its private cleanup acknowledgement. */
export function bindInboxRuntime(home: string, owner: InboxOwnership): () => void {
  assertInboxRuntimeOwnership(home, owner)
  if (owners.get(owner) !== 'available') throw new Error('Inbox ownership is already bound to a Runtime')
  owners.set(owner, 'bound')
  return () => {
    if (owners.get(owner) === 'bound') owners.set(owner, 'finished')
  }
}

export function acquireInboxOwnership(
  home: string,
  instanceId = process.env.LOFIBOT_INSTANCE_ID?.trim() || 'local',
): InboxOwnership {
  mkdirSync(home, { recursive: true })
  const parent = realpathSync(home)
  const privateHome = inboxExecutionHome(parent)
  mkdirSync(privateHome, { recursive: true, mode: 0o700 })
  if (lstatSync(privateHome).isSymbolicLink()) throw new Error('private Inbox Runtime cannot be a symlink')
  const lockPath = join(parent, 'inbox-ownership.db')
  const db = new DatabaseSync(lockPath)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    const mode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
    if (mode !== 'delete') throw new Error('Inbox lock database must use the delete journal mode')
    db.exec('BEGIN EXCLUSIVE')
    const identity = createHash('sha256').update(instanceId).digest('hex')
    const initialized = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'inbox_owner'",
    ).get()
    if (!initialized) {
      db.exec('CREATE TABLE inbox_owner (identity TEXT PRIMARY KEY NOT NULL)')
      db.prepare('INSERT INTO inbox_owner (identity) VALUES (?)').run(identity)
      db.exec('COMMIT')
      // A racing owner may acquire this lock before the next statement. No
      // Runtime has started yet, so losing the race is safe.
      db.exec('BEGIN EXCLUSIVE')
    }
    const row = db.prepare('SELECT identity FROM inbox_owner').get()
    if (row?.identity !== identity) throw new Error('private Inbox Runtime is bound to a different instance')
  } catch (error) {
    db.close()
    if (error && typeof error === 'object' && 'errcode' in error && error.errcode === 5) {
      throw new Error('Inbox is already owned by another process')
    }
    throw error
  }
  const ownership: InboxOwnership = Object.freeze({
    home: privateHome,
    instanceId,
    close: () => {
      const state = owners.get(ownership)
      if (!state) return
      if (state === 'bound') throw new Error('cannot release Inbox ownership with an active Runtime')
      db.close()
      owners.delete(ownership)
    },
  })
  owners.set(ownership, 'available')
  return ownership
}
