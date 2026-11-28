import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { consumeLocalInboxOnce, localInboxId } from '../src/harness/inbox-ingress.ts'
import { acquireInboxOwnership } from '../src/harness/inbox-ownership.ts'
import { MockModel } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import { Store } from '../src/store/sqlite.ts'

function inbox(home: string, args: string[], input?: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'inbox', ...args], {
    env: { ...process.env, LOFIBOT_HOME: home, LOFIBOT_INSTANCE_ID: 'local', NODE_NO_WARNINGS: '1' },
    input, encoding: 'utf8', timeout: 10_000,
  })
}

it('persists the original instant, deduplicates equivalent timestamps, and consumes only when due after reopen', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-schedule-'))
  const raw = '2040-02-29T08:00:00+08:00'
  const canonical = '2040-02-29T00:00:00.000Z'
  const due = Date.parse(canonical)
  const task = 'Prepare a local summary'
  const inboxId = localInboxId('local')
  try {
    const accepted = inbox(home, ['schedule', 'later', raw], task)
    expect(accepted.status, accepted.stderr).toBe(0)
    const { eventId } = JSON.parse(accepted.stdout) as { eventId: string }
    const duplicate = inbox(home, ['schedule', 'later', canonical], task)
    expect(duplicate.status, duplicate.stderr).toBe(0)
    expect(JSON.parse(duplicate.stdout)).toEqual({ status: 'duplicate', eventId })
    for (const [instant, text] of [
      ['2040-02-29T00:00:01Z', task],
      [canonical, 'Different task'],
    ] as const) {
      const conflict = inbox(home, ['schedule', 'later', instant], text)
      expect(conflict.status).toBe(1)
      expect(JSON.parse(conflict.stdout)).toEqual({ status: 'conflict', eventId })
    }
    const immediate = inbox(home, ['submit', 'later'], task)
    expect(immediate.status).toBe(1)
    expect(JSON.parse(immediate.stdout)).toEqual({ status: 'conflict', eventId })
    expect(JSON.parse(inbox(home, ['show', eventId]).stdout)).toMatchObject({
      eventId, state: 'queued', scheduledAt: canonical, attempts: 0,
    })
    const initial = Store.openReadOnly(home)
    try {
      expect(initial.inbox.event(eventId)).toMatchObject({ availableAt: due, payloadVersion: 2 })
      expect(initial.inbox.activeRun(inboxId)).toBeUndefined()
    } finally {
      initial.close()
    }

    for (const tick of [due - 1, due]) {
      const owner = acquireInboxOwnership(home, 'local')
      const store = new Store(home)
      const runtime = Runtime.create({
        home: owner.home, inboxOwnership: owner, instanceId: 'local', model: new MockModel(),
      })
      try {
        runtime.startInboxConsumer()
        vi.spyOn(runtime.harness, 'launch').mockResolvedValue(undefined)
        expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, tick)).toBe(tick === due)
        expect(runtime.store.listDocs('trigger')).toHaveLength(tick === due ? 1 : 0)
        if (tick === due) {
          expect(runtime.store.listDocs('trigger')).toMatchObject([{ at: canonical, human: true }])
          expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, tick + 1)).toBe(false)
          expect(runtime.store.listOutbox()).toEqual([])
          expect(store.inbox.event(eventId)?.attempts).toBe(1)
        }
      } finally {
        await runtime.finish()
        store.close()
        owner.close()
      }
    }
    expect(JSON.parse(inbox(home, ['show', eventId]).stdout)).toMatchObject({
      eventId, state: 'active', ingressState: 'completed', scheduledAt: canonical, attempts: 1,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('rejects invalid calendar dates and timezone-less or submillisecond timestamps before creating state', () => {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-schedule-invalid-'))
  try {
    for (const time of ['2041-02-29T00:00:00Z', '2040-02-29T00:00:00', '2040-02-29T24:00:00Z', '2040-02-29T00:00:00.1234Z']) {
      const result = inbox(home, ['schedule', 'later', time], 'task text')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('RFC3339')
    }
    expect(() => Store.openReadOnly(home)).toThrow(/does not exist/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)
