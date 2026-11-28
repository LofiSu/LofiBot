import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { acquireInboxOwnership, inboxExecutionHome } from '../src/harness/inbox-ownership.ts'
import { consumeLocalInboxOnce, localInboxId, localInboxTextDigest, LOCAL_INBOX_NAMESPACE, LOCAL_INBOX_ROUTE } from '../src/harness/inbox-ingress.ts'
import { Runtime } from '../src/runtime.ts'
import { Store } from '../src/store/sqlite.ts'
import { MockModel } from '../src/harness/model.ts'

const homes: string[] = []
function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'lofibot-inbox-consume-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

it('fences a competing process and releases SQLite ownership after SIGKILL', async () => {
  const home = tempHome()
  const lockUrl = new URL('../src/harness/inbox-ownership.ts', import.meta.url).href
  const child = spawn(process.execPath, [
    '--experimental-strip-types', '--input-type=module', '-e', `
      const { acquireInboxOwnership } = await import(process.argv[1])
      acquireInboxOwnership(process.argv[2])
      console.log('ready')
      setInterval(() => {}, 1000)
    `, lockUrl, home,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(child, 'exit')
  try {
    const [ready] = await Promise.race([
      once(child.stdout, 'data'),
      exited.then(() => { throw new Error('lock owner exited before ready') }),
    ])
    expect(String(ready).trim()).toBe('ready')
    expect(() => acquireInboxOwnership(home)).toThrow(/already owned/)
    expect(() => Runtime.create({ home: inboxExecutionHome(home), model: new MockModel() })).toThrow(/ownership/)
    const alias = join(home, 'execution-alias')
    symlinkSync(inboxExecutionHome(home), alias, 'dir')
    expect(() => Runtime.create({ home: alias, model: new MockModel() })).toThrow(/ownership/)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  const replacement = acquireInboxOwnership(home)
  replacement.close()
  expect(() => acquireInboxOwnership(home, 'different-instance')).toThrow(/bound to a different instance/)
})

it('allows one Runtime per ownership and holds the lock until shutdown drains', async () => {
  const home = tempHome()
  const owner = acquireInboxOwnership(home)
  const options = { home: owner.home, model: new MockModel(), inboxOwnership: owner }
  const runtime = Runtime.create(options)
  let releaseDrain: (() => void) | undefined
  try {
    expect(() => Runtime.create(options)).toThrow(/already bound/)
    runtime.startInboxConsumer()
    expect(() => runtime.startInboxConsumer()).toThrow(/already started/)
    expect(() => owner.close()).toThrow(/active Runtime/)
    const drain = new Promise<void>(resolve => { releaseDrain = resolve })
    vi.spyOn(runtime.harness, 'jobsSettled').mockImplementationOnce(() => drain)
    const finishing = runtime.finish()
    expect(runtime.finish()).toBe(finishing)
    expect(() => runtime.assertInboxIngressOpen(owner)).toThrow(/not accepting ingress/)
    expect(() => owner.close()).toThrow(/active Runtime/)
    expect(() => acquireInboxOwnership(home)).toThrow(/already owned/)
    releaseDrain?.()
    await finishing
    expect(() => Runtime.create(options)).toThrow(/already bound/)
  } finally {
    releaseDrain?.()
    await runtime.finish()
    owner.close()
  }
  acquireInboxOwnership(home).close()
})

it('makes a failed construction closable while consuming its single-use ownership', () => {
  const home = tempHome()
  const owner = acquireInboxOwnership(home)
  const options = { home: owner.home, model: new MockModel(), inboxOwnership: owner }
  try {
    expect(() => Runtime.create({
      ...options, env: { LOFIBOT_LOCAL_AGENTS: 'bad-config' },
    })).toThrow(/LOCAL_AGENTS/)
    expect(() => Runtime.create(options)).toThrow(/already bound/)
  } finally {
    owner.close()
  }
  acquireInboxOwnership(home).close()
})

it('recovers a lost claim and exposes durable handoff while the linked Ticket remains live', async () => {
  const home = tempHome()
  const store = new Store(home)
  const text = 'Please prepare the issue summary'
  const at = 1795881600000
  const inboxId = localInboxId('local')
  const { eventId } = store.inbox.append({
    inboxId, sourceNamespace: LOCAL_INBOX_NAMESPACE, routeKey: LOCAL_INBOX_ROUTE,
    sourceEventId: 'test-event', payloadVersion: 1, payloadDigest: localInboxTextDigest(text),
    payloadRef: store.putSpill(JSON.stringify({ text, acceptedAt: new Date(at).toISOString() })),
    availableAt: at, maxAttempts: 3,
  })
  const previous = store.inbox.claim(inboxId, at)!
  const owner = acquireInboxOwnership(home)
  const runtime = Runtime.create({ home: inboxExecutionHome(home), model: new MockModel(), inboxOwnership: owner, jobDelayMs: 20 })
  try {
    runtime.startInboxConsumer()
    let releaseIntake: (() => void) | undefined
    const gate = new Promise<void>(resolve => { releaseIntake = resolve })
    const ingest = runtime.ingestAsync.bind(runtime)
    vi.spyOn(runtime, 'ingestAsync').mockImplementationOnce(async trigger => {
      await gate
      return ingest(trigger)
    })
    const active = consumeLocalInboxOnce(store, runtime, owner, inboxId, at + 1)
    try {
      expect(await consumeLocalInboxOnce(store, runtime, owner, inboxId, at + 2)).toBe(false)
      expect(store.inbox.event(eventId)?.attempts).toBe(2)
    } finally {
      releaseIntake?.()
      expect(await active).toBe(true)
    }
    expect(store.inbox.run(previous.id)?.state).toBe('abandoned')
    const event = store.inbox.event(eventId)!
    expect(event.attempts).toBe(2)
    expect(store.inbox.run(event.runId!)?.state).toBe('waiting')
    expect(store.getDoc('inbox_handoff', eventId)).toMatchObject({
      state: 'waiting', triggerId: expect.stringMatching(/^trg_inbox_/),
    })
    expect(runtime.store.listDocs('ticket')).toMatchObject([{ id: 'ticket_1' }])
    expect(runtime.store.listDocs('trigger')).toHaveLength(1)
  } finally {
    await runtime.finish()
    store.close()
    owner.close()
  }
})


it('reconciles an Intake commit after SIGKILL through the resident CLI entry', async () => {
  const home = tempHome()
  const parent = new Store(home)
  const model = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Reviewed the task.' }, finish_reason: 'stop' }],
    }))
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  if (!address || typeof address === 'string') throw new Error('model fixture has no address')
  const env = {
    ...process.env, LOFIBOT_HOME: home, LOFIBOT_INSTANCE_ID: 'local',
    LOFIBOT_API_BASE: `http://127.0.0.1:${address.port}/v1`,
    LOFIBOT_API_KEY: 'inbox-owner-fixture-key',
    LOFIBOT_API_MODEL: 'test-model',
    LOFIBOT_PROVIDER: 'openai',
    NODE_NO_WARNINGS: '1',
  }
  const inboxId = localInboxId('local')
  function appendEvent(key: string): string {
    const text = `Prepare summary ${key}`
    const at = Date.now()
    return parent.inbox.append({
      inboxId, sourceNamespace: LOCAL_INBOX_NAMESPACE, routeKey: LOCAL_INBOX_ROUTE,
      sourceEventId: key, payloadVersion: 1, payloadDigest: localInboxTextDigest(text),
      payloadRef: parent.putSpill(JSON.stringify({ text, acceptedAt: new Date(at).toISOString() })),
      availableAt: at, maxAttempts: 3,
    }).eventId
  }
  const interrupted = appendEvent('one')
  const untouched = appendEvent('two')
  const fixture = `
    const { Runtime } = await import('./src/runtime.ts')
    const { Store } = await import('./src/store/sqlite.ts')
    const { beginDelegateOperation } = await import('./src/core/external-effects.ts')
    const { acquireInboxOwnership } = await import('./src/harness/inbox-ownership.ts')
    const { localInboxId, readLocalInboxTrigger } = await import('./src/harness/inbox-ingress.ts')
    const home = process.env.LOFIBOT_HOME
    const owner = acquireInboxOwnership(home)
    const parent = new Store(home)
    const runtime = Runtime.create({ home: owner.home, inboxOwnership: owner })
    runtime.startInboxConsumer()
    const claim = parent.inbox.claim(localInboxId('local'), Date.now())
    await runtime.ingestAsync(readLocalInboxTrigger(parent, claim.events[0]))
    const ticket = runtime.store.listDocs('ticket')[0]
    beginDelegateOperation({
      store: runtime.store, ticketId: ticket.id, assignmentId: ticket.assignments[0].id,
      sessionId: 'worker_fixture', agent: 'fixture', task: 'prepare', now: new Date().toISOString(),
    })
    console.log('fixture-intake-committed')
    setInterval(() => {}, 1000)
  `
  const processes: { child: ReturnType<typeof spawn>; exited: Promise<unknown[]> }[] = []
  function start(args: string[]) {
    const child = spawn(process.execPath, ['--import', 'tsx', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'exit')
    let output = ''
    child.stdout?.on('data', data => { output += String(data) })
    child.stderr?.on('data', data => { output += String(data) })
    processes.push({ child, exited })
    return { child, exited, output: () => output }
  }
  async function until(condition: () => boolean, diagnostic: () => string): Promise<void> {
    const deadline = Date.now() + 15_000
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Inbox fixture timed out: ${diagnostic()}`)
      await wait(25)
    }
  }

  try {
    const previous = start(['--input-type=module', '-e', fixture])
    await until(() => previous.output().includes('fixture-intake-committed'), previous.output)
    const previousRun = parent.inbox.activeRun(inboxId)!
    expect(parent.inbox.event(interrupted)?.state).toBe('running')
    expect(parent.inbox.event(untouched)?.state).toBe('queued')
    expect(parent.getDoc('inbox_handoff', interrupted)).toBeUndefined()

    const contender = start(['src/cli/main.ts', 'inbox', 'serve'])
    expect((await contender.exited)[0]).toBe(1)
    expect(contender.output()).toContain('Inbox is already owned')
    expect(parent.inbox.activeRun(inboxId)?.id).toBe(previousRun.id)

    previous.child.kill('SIGKILL')
    await previous.exited
    const resumed = start(['src/cli/main.ts', 'inbox', 'serve'])
    await until(() => [interrupted, untouched].every(id =>
      parent.getDoc<{ state: string }>('inbox_handoff', id)?.state === 'waiting',
    ), resumed.output)

    expect(parent.inbox.event(interrupted)?.attempts).toBe(1)
    expect(parent.inbox.run(previousRun.id)?.state).toBe('waiting')
    const execution = Store.openReadOnly(inboxExecutionHome(home))
    try {
      expect(execution.listDocs('trigger')).toHaveLength(2)
      expect(execution.listDocs('ticket')).toHaveLength(2)
      expect(execution.listDocs('external_op')).toMatchObject([{ phase: 'unknown_outcome' }])
    } finally {
      execution.close()
    }
    const status = start(['src/cli/main.ts', 'inbox', 'show', interrupted])
    expect((await status.exited)[0]).toBe(0)
    expect(JSON.parse(status.output())).toMatchObject({
      eventId: interrupted, ingressState: 'completed', execution: { state: expect.any(String) },
      handoff: { ticketIds: [expect.stringMatching(/^ticket_/)] },
      ticketStages: [expect.objectContaining({ stage: expect.any(String) })],
    })
    resumed.child.kill('SIGTERM')
    expect((await resumed.exited)[0]).toBe(0)
  } finally {
    for (const { child } of processes) child.kill('SIGKILL')
    await Promise.all(processes.map(({ exited }) => exited))
    parent.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
  }
}, 30_000)
