import fs from 'node:fs'
import { expect, it, vi } from 'vitest'
import { BennyReports } from '../src/core/workflow-benny-report.ts'
import { Runtime, type RuntimeOptions } from '../src/runtime.ts'
import { OWNER_INBOX_ID } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

it('classifies a durable Slack report once after its receiving process has closed', async () => {
  const home = tempHome()
  const scope = { owner: 'owner', project: 'product', origin: {
    workspace: 'TTEAM', channel: 'CPRODUCT', thread: '123.000001', message: '123.000001',
  } }
  const handler = vi.fn<NonNullable<RuntimeOptions['bennyTriage']>['classify']>(async (store, id) => {
    const reports = new BennyReports(store, () => true)
    const report = reports.findForClassification(id)
    expect(report?.text).toBe('Wrong list count')
    return reports.classify(scope, { kind: 'defect', summary: 'Wrong list count' }) ? 'classified' : 'retry'
  })
  const open = (admission = 'original') => Runtime.create({
    home,
    model: new ScriptedModel(() => ({ text: 'fixture' })),
    bennyTriage: { admission, classify: handler },
  })
  const now = Date.now.bind(Date)
  let offset = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + offset)
  let runtime = open()
  try {
    const reports = new BennyReports(runtime.store, () => true, id => runtime.acceptBennyReport(id))
    const report = reports.receive(scope, 'Wrong list count')!
    expect(reports.receive(scope, 'Wrong list count')?.id).toBe(report.id)
    const key = { source: 'benny-triage', sourceEventId: report.id }
    expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('queued')
    expect(handler).not.toHaveBeenCalled()
    await runtime.finish()

    runtime = open('changed')
    expect(new BennyReports(runtime.store, () => true, id => runtime.acceptBennyReport(id))
      .receive(scope, 'Wrong list count')?.id).toBe(report.id)
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('queued')
    expect(handler).not.toHaveBeenCalled()
    await runtime.finish()

    runtime = open()
    offset = 16_000
    const log = vi.spyOn(runtime.log, 'info')
    handler.mockRejectedValueOnce(new Error('raw model provider body sentinel'))
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    offset += 2_000
    await vi.waitFor(async () => {
      await runtime.drainInbox()
      expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key)).toBe('finished')
    }, { timeout: 8_000, interval: 100 })
    expect(handler).toHaveBeenCalledTimes(2)
    expect(log.mock.calls.flat().some(line => line.includes('Benny triage failed'))).toBe(true)
    expect(log.mock.calls.flat().some(line => line.includes('raw model provider body sentinel'))).toBe(false)
    expect(new BennyReports(runtime.store, () => true).findForClassification(report.id)?.classification)
      .toMatchObject({ kind: 'defect' })
  } finally {
    if (runtime.store.isOpen) await runtime.finish()
    clock.mockRestore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it.each(['rotated', undefined])('ends a held Benny event after classification or expiry with admission %s', async admissionAfterRestart => {
  const home = tempHome()
  const scope = (thread: string) => ({ owner: 'owner', project: 'product', origin: {
    workspace: 'TTEAM', channel: 'CPRODUCT', thread, message: thread,
  } })
  const handler = vi.fn<NonNullable<RuntimeOptions['bennyTriage']>['classify']>(async () => 'classified')
  const open = (admission: string | undefined) => Runtime.create({
    home,
    model: new ScriptedModel(() => ({ text: 'fixture' })),
    bennyTriage: admission ? { admission, classify: handler } : undefined,
  })
  const now = Date.now.bind(Date)
  let offset = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + offset)
  let runtime = open('original')
  try {
    const reports = new BennyReports(runtime.store, () => true, id => runtime.acceptBennyReport(id))
    const manual = reports.receive(scope('200.000001'), 'Wrong list count')!
    const stale = reports.receive(scope('300.000001'), 'Slow page')!
    const key = (id: string) => ({ source: 'benny-triage', sourceEventId: id })
    await runtime.finish()

    runtime = open(admissionAfterRestart)
    new BennyReports(runtime.store, () => true).classify(scope('200.000001'), { kind: 'defect', summary: 'Wrong list count' })
    const log = vi.spyOn(runtime.log, 'info')
    runtime.start({ inbox: true })
    await runtime.drainInbox()
    expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key(manual.id))).toBe('finished')
    expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key(stale.id))).toBe('queued')

    offset = 25 * 60 * 60_000
    await vi.waitFor(async () => {
      await runtime.drainInbox()
      expect(runtime.store.inboxEventState(OWNER_INBOX_ID, key(stale.id))).toBe('failed')
    }, { timeout: 8_000, interval: 100 })
    expect(handler).not.toHaveBeenCalled()
    expect(log.mock.calls.flat().some(line => line.includes(`lofibot benny triage ${stale.id}`))).toBe(true)
  } finally {
    if (runtime.store.isOpen) await runtime.finish()
    clock.mockRestore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
