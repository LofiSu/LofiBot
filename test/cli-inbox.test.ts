import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'

const homes: string[] = []
const secret = 'local-api-secret-123'
const mcpSecret = 'local-mcp-secret-123'
const configSecret = 'local-connect-secret-123'

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-cli-inbox-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function inbox(home: string, args: string[], input?: string | Buffer, instanceId = 'local') {
  const env = {
    ...process.env,
    LOFIBOT_HOME: home,
    LOFIBOT_INSTANCE_ID: instanceId,
    LOFIBOT_API_BASE: 'http://127.0.0.1:9/v1',
    LOFIBOT_API_KEY: secret,
    LOFIBOT_MCP_SERVERS: JSON.stringify([{
      name: 'test', command: 'absent-test-program', env: { MCP_TOKEN: mcpSecret },
    }]),
    GOOGLE_WORKSPACE_CREDENTIALS: JSON.stringify({
      clientId: 'local-client-config', clientSecret: configSecret, refreshToken: 'local-refresh-config',
    }),
    NODE_NO_WARNINGS: '1',
  }
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'inbox', ...args], {
    env, input, encoding: 'utf8', timeout: 10_000,
  })
}

describe('local durable inbox CLI', () => {
  it('stores one redacted owner payload, detects replay and conflict, and keeps work queued', () => {
    const home = tempHome()
    writeFileSync(join(home, 'connectors.json'), JSON.stringify({ enabled: true }))
    const text = `Hello ${secret} ${mcpSecret} ${configSecret}`
    const accepted = inbox(home, ['submit', 'task-one'], text)
    expect(accepted.status, accepted.stderr).toBe(0)
    const result = JSON.parse(accepted.stdout) as { status: string; eventId: string }
    expect(result).toMatchObject({ status: 'accepted' })
    const replay = inbox(home, ['submit', 'task-one'], text)
    expect(replay.status, replay.stderr).toBe(0)
    expect(JSON.parse(replay.stdout)).toEqual({ status: 'duplicate', eventId: result.eventId })
    const conflict = inbox(home, ['submit', 'task-one'], 'different text')
    expect(conflict.status, conflict.stderr).toBe(1)
    expect(JSON.parse(conflict.stdout)).toEqual({ status: 'conflict', eventId: result.eventId })

    const shown = inbox(home, ['show', result.eventId])
    expect(shown.status, shown.stderr).toBe(0)
    expect(JSON.parse(shown.stdout)).toEqual({
      eventId: result.eventId, state: 'queued', ingressState: 'queued', attempts: 0, conflictCount: 1, runId: null,
      execution: { state: 'pending', reason: 'awaiting-handoff' },
    })
    expect(inbox(home, ['show', result.eventId], undefined, 'other-instance').status).toBe(1)

    const db = new DatabaseSync(join(home, 'lofibot.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS count FROM spills').get()).toMatchObject({ count: 1 })
    } finally {
      db.close()
    }

    const store = Store.openReadOnly(home)
    try {
      const event = store.inbox.event(result.eventId)!
      expect(event).toMatchObject({
        sourceNamespace: 'owner-cli', sourceEventId: expect.stringMatching(/^[a-f0-9]{64}$/), routeKey: 'cli:local', payloadVersion: 1,
      })
      expect(JSON.parse(store.getSpill(event.payloadRef)!)).toMatchObject({
        text: 'Hello [redacted] [redacted] [redacted]',
        acceptedAt: expect.any(String),
      })
      expect(store.spillGrants(event.payloadRef)).toEqual([])
      expect(store.listDocs('ticket')).toEqual([])
      expect(store.listDocs('trigger')).toEqual([])
      expect(store.inbox.activeRun(event.inboxId)).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('rejects oversized, invalid and empty input without creating state or exposing keys', () => {
    const home = tempHome()
    for (const input of [' '.repeat(3), 'x'.repeat(16 * 1024 + 1), Buffer.from([0xff])]) {
      const result = inbox(home, ['submit', 'task-one'], input)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
    }
    const keyResult = inbox(home, ['submit', secret], 'ordinary task')
    expect(keyResult.status).toBe(1)
    expect(keyResult.stderr).not.toContain(secret)
    writeFileSync(join(home, 'vault.json'), 'malformed', { mode: 0o600 })
    const badVault = inbox(home, ['submit', 'task-one'], 'ordinary task')
    expect(badVault.status).toBe(1)
    expect(badVault.stderr).toContain('could not load redaction configuration')
    expect(() => Store.openReadOnly(home)).toThrow(/does not exist/)
  })
})
