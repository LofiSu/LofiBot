import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { cliTrigger } from '../src/channels/cli.ts'
import { workerModelProfilesFromEnv } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { Store } from '../src/store/sqlite.ts'

const key = 'test-worker-profile-secret'

function cli(home: string, env: NodeJS.ProcessEnv, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], {
      env: { ...env, PATH: process.env.PATH, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
}

it('rejects arbitrary endpoints and keeps credentials out of a persisted profile identity', () => {
  const env = { LOFIBOT_API_BASE: 'http://127.0.0.1:1/v1', LOFIBOT_API_KEY: key, LOFIBOT_API_MODEL: 'default' }
  expect(workerModelProfilesFromEnv(env).size).toBe(0)
  expect(() => workerModelProfilesFromEnv({
    ...env, LOFIBOT_WORKER_MODEL_PROFILES: '{"review":"https://elsewhere.test"}',
  })).toThrow(/concrete model IDs/)
  expect(() => workerModelProfilesFromEnv({
    ...env, LOFIBOT_WORKER_MODEL_PROFILES: '{"review":{"url":"https://elsewhere.test"}}',
  })).toThrow(/concrete model IDs/)
  const configured = { ...env, LOFIBOT_WORKER_MODEL_PROFILES: '{"review":"test-model"}' }
  const selection = workerModelProfilesFromEnv(configured).get('review')!.selection
  expect(selection).toEqual({ profile: 'review', configuration: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(JSON.stringify(selection)).not.toContain(key)
  expect(workerModelProfilesFromEnv({ ...configured, LOFIBOT_API_KEY: 'rotated-secret' })
    .get('review')!.selection).toEqual(selection)
})

it('uses the selected model for a real CLI Worker task and blocks a changed selection on recovery', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worker-profile-'))
  const requests: { model: string; messages: { role: string; content: string }[] }[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { content: 'fixture result' } }] }))
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const env = {
      LOFIBOT_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      LOFIBOT_API_KEY: key,
      LOFIBOT_API_MODEL: 'default-model',
      LOFIBOT_ROUTER_MODEL: 'router-default',
      LOFIBOT_WORKER_MODEL: 'worker-default',
      LOFIBOT_WORKER_MODEL_PROFILES: '{"review":"worker-review","fast":"worker-fast"}',
      LOFIBOT_API_TIMEOUT_MS: '2000',
    }
    const rejected = await cli(home, env, ['chat', '--worker-model', 'not-allowed', 'fix the build'])
    expect(rejected.code).not.toBe(0)
    expect(rejected.stderr).toContain('unknown Worker model profile')
    expect(requests).toEqual([])
    const remote = await cli(home, { ...env, LOFIBOT_MESH_REQUIRED_CAPABILITIES: 'remote-only' },
      ['chat', '--worker-model=review', 'fix the build'])
    expect(remote.code).not.toBe(0)
    expect(remote.stderr).toContain('incompatible with required remote capabilities')
    expect(requests).toEqual([])

    const shared = await cli(home, env, ['chat', 'fix the shared timeout'])
    expect(shared.code, shared.stderr).toBe(0)
    requests.length = 0
    const selected = await cli(home, env, ['chat', '--worker-model', 'review', 'fix the login timeout'])
    expect(selected.code, selected.stderr).toBe(0)
    expect(requests.map(request => request.model)).toContain('router-default')
    expect(requests.map(request => request.model)).toContain('worker-review')
    expect(requests.filter(request => request.messages.at(-1)?.content.startsWith('TASK\n')
      && request.messages.at(-1)?.content.includes('fix the login timeout'))
      .map(request => request.model)).toEqual(['worker-review'])

    const second = await cli(home, env, ['chat', '--worker-model=fast', 'fix the reports timeout'])
    expect(second.code, second.stderr).toBe(0)
    expect(requests.filter(request => request.messages.at(-1)?.content.startsWith('TASK\n')
      && request.messages.at(-1)?.content.includes('fix the reports timeout'))
      .map(request => request.model)).toEqual(['worker-fast'])

    let read = Store.openReadOnly(home)
    const tickets = read.listDocs<Ticket>('ticket')
    const original = tickets.find(ticket => ticket.workerModel?.profile === 'review')
    const fast = tickets.find(ticket => ticket.workerModel?.profile === 'fast')
    const unprofiled = tickets.find(ticket => ticket.brief === 'fix the shared timeout')
    expect(unprofiled?.threadKeys).toEqual(['cli:local'])
    expect(unprofiled?.workerModel).toBeUndefined()
    expect(original?.threadKeys).toEqual([expect.stringMatching(/^cli:task-/)])
    expect(fast?.threadKeys).toEqual([expect.stringMatching(/^cli:task-/)])
    expect(fast?.threadKeys).not.toEqual(original?.threadKeys)
    expect(fast?.workerModel).toEqual(workerModelProfilesFromEnv(env).get('fast')?.selection)
    read.close()
    expect(original?.workerModel).toEqual(workerModelProfilesFromEnv(env).get('review')?.selection)
    expect(original?.brief).toBe('fix the login timeout')
    expect(original?.assignments.at(-1)?.state).toBe('running')
    const tasks = await cli(home, env, ['tasks'])
    expect(tasks.stdout).toContain('worker-model=review')

    requests.length = 0
    const remapped = { ...env, LOFIBOT_WORKER_MODEL_PROFILES: '{"review":"worker-other"}' }
    const ordinary = await cli(home, remapped, ['chat', 'fix the checkout timeout'])
    expect(ordinary.code, ordinary.stderr).toBe(0)
    expect(requests.map(request => request.model)).toContain('worker-default')
    expect(requests.map(request => request.model)).not.toContain('worker-other')
    expect(requests.filter(request => request.messages.at(-1)?.content.startsWith('TASK\n'))
      .every(request => !request.messages.at(-1)?.content.includes(`ticketId=${original!.id}\n`))).toBe(true)

    read = Store.openReadOnly(home)
    const recovered = read.getDoc<Ticket>('ticket', original!.id)
    read.close()
    expect(recovered?.workerModel).toEqual(original?.workerModel)
    expect(recovered?.assignments.at(-1)?.report).toMatchObject({ kind: 'blocked' })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('ignores inbound metadata that claims a Worker profile', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worker-profile-trust-'))
  const runtime = Runtime.create({ home, env: {}, singleSession: true })
  try {
    const trigger = cliTrigger({ text: 'fix the login timeout', id: 'trg_cli_untrusted_profile' })
    trigger.meta.workerModel = { profile: 'spoof', configuration: 'fake' }
    expect(runtime.ingest(trigger)).toBe('stored')
    await runtime.finish()
    const read = Store.openReadOnly(home)
    try {
      expect(read.getDoc<Trigger>('trigger', trigger.id)?.meta.workerModel).toBeUndefined()
      const tickets = read.listDocs<Ticket>('ticket')
      expect(tickets.length).toBeGreaterThan(0)
      expect(tickets.every(ticket => ticket.workerModel === undefined)).toBe(true)
    } finally {
      read.close()
    }
  } finally {
    if (runtime.store.isOpen) await runtime.finish()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('reserves the final model call only once across SQLite connections', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worker-budget-'))
  const first = new Store(home)
  const other = new Store(home)
  const choice = { profile: 'review', configuration: 'config', maxCallsPerTask: 2 }
  try {
    const a1 = { id: 'asg_1', state: 'running' }
    const a2 = { id: 'asg_2', state: 'running' }
    first.putDoc('ticket', 'ticket_budget', { workerModel: choice, assignments: [a1] })
    expect(first.reserveWorkerModelCall('ticket_budget', a1.id, { ...choice, maxCallsPerTask: 3 })).toBe(false)
    expect(first.reserveWorkerModelCall('ticket_budget', a1.id, choice)).toBe(true)
    expect(other.workerModelCallsReserved('ticket_budget')).toBe(1)
    const replacement = { workerModel: choice, assignments: [{ ...a1, state: 'ended' }, a2] }
    other.putDoc('ticket', 'ticket_budget', replacement)
    expect(first.reserveWorkerModelCall('ticket_budget', a1.id, choice)).toBe(false)
    expect(other.reserveWorkerModelCall('ticket_budget', a2.id, choice)).toBe(true)
    // A later Ticket write must not replace the separate durable counter.
    first.putDoc('ticket', 'ticket_budget', replacement)
    expect(first.reserveWorkerModelCall('ticket_budget', a1.id, choice)).toBe(false)
    expect(other.reserveWorkerModelCall('ticket_budget', a2.id, choice)).toBe(false)
    expect(first.workerModelCallsReserved('ticket_budget')).toBe(2)
  } finally {
    other.close()
    first.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('enforces a snapshotted budget on each native completion after restart', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worker-budget-cli-'))
  let budgetCalls = 0
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string; messages: { role: string; content: string }[]
      }
      if (payload.model === 'budget-worker') {
        budgetCalls += 1
        if (budgetCalls === 1) {
          response.writeHead(500).end('fixture interrupted completion')
          return
        }
      }
      const callProgress = payload.model === 'budget-worker' && budgetCalls === 2
      const id = /ticketId=(ticket_\d+)/.exec(payload.messages.at(-1)?.content ?? '')?.[1]
      const message = callProgress && id
        ? {
          content: '',
          tool_calls: [{
            id: 'spend-second-call', type: 'function',
            function: {
              name: 'report_to_router',
              arguments: JSON.stringify({ ticketId: id, kind: 'progress', text: 'Still working', deliver: false }),
            },
          }],
        }
        : { content: 'fixture result' }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message }] }))
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const env = {
      LOFIBOT_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      LOFIBOT_API_KEY: key,
      LOFIBOT_API_MODEL: 'default-model',
      LOFIBOT_WORKER_MODEL: 'worker-default',
      LOFIBOT_WORKER_MODEL_PROFILES: '{"review":{"model":"budget-worker","maxCallsPerTask":2}}',
      LOFIBOT_API_TIMEOUT_MS: '2000',
    }
    expect(() => workerModelProfilesFromEnv({
      ...env, LOFIBOT_WORKER_MODEL_PROFILES: '{"review":{"model":"budget-worker","maxCallsPerTask":0}}',
    })).toThrow(/positive safe integer/)
    const started = await cli(home, env, ['chat', '--worker-model=review', 'fix the login timeout'])
    expect(started.code, started.stderr).toBe(0)
    expect(budgetCalls).toBe(1)
    let read = Store.openReadOnly(home)
    const ticket = read.listDocs<Ticket>('ticket').find(item => item.workerModel?.profile === 'review')
    expect(ticket?.workerModel?.maxCallsPerTask).toBe(2)
    expect(read.workerModelCallsReserved(ticket!.id)).toBe(1)
    read.close()

    const newDefault = {
      ...env,
      LOFIBOT_WORKER_MODEL_PROFILES: '{"review":{"model":"budget-worker","maxCallsPerTask":9}}',
    }
    const restarted = await cli(home, newDefault, ['chat', 'fix the other timeout'])
    expect(restarted.code, restarted.stderr).toBe(0)
    expect(budgetCalls).toBe(2)
    read = Store.openReadOnly(home)
    try {
      const persisted = read.getDoc<Ticket>('ticket', ticket!.id)
      expect(persisted?.workerModel?.maxCallsPerTask).toBe(2)
      expect(read.workerModelCallsReserved(ticket!.id)).toBe(2)
      expect(persisted?.assignments.at(-1)?.report).toMatchObject({
        kind: 'blocked', text: 'Worker model call budget exhausted (2/2 reserved).',
      })
    } finally {
      read.close()
    }
    const tasks = await cli(home, newDefault, ['tasks'])
    expect(tasks.stdout).toContain('worker-model-calls=2/2')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('keeps a stale native turn from blocking its replacement when the final call is used', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worker-budget-replacement-'))
  const replacementId = 'asg_replacement'
  let ticketId: string | undefined
  let exchangeError: unknown
  let budgetCalls = 0
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as { model: string }
      if (payload.model === 'budget-worker' && ++budgetCalls === 1) {
        const concurrent = new Store(home)
        try {
          const ticket = concurrent.listDocs<Ticket>('ticket').find(item => item.workerModel?.profile === 'review')!
          ticketId = ticket.id
          const stale = ticket.assignments.at(-1)!
          stale.state = 'ended'
          ticket.assignments.push({ id: replacementId, state: 'running', speculative: ticket.speculative })
          concurrent.putDoc('ticket', ticket.id, ticket)
          expect(concurrent.reserveWorkerModelCall(ticket.id, stale.id, ticket.workerModel!)).toBe(false)
          expect(concurrent.reserveWorkerModelCall(ticket.id, replacementId, ticket.workerModel!)).toBe(true)
        } catch (error) {
          exchangeError = error
        } finally {
          concurrent.close()
        }
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ choices: [{ message: {
          content: '', tool_calls: [{
            id: 'stale-start-job', type: 'function',
            function: { name: 'start_job', arguments: '{"name":"stale-job-must-not-start"}' },
          }],
        } }] }))
        return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { content: 'fixture result' } }] }))
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const env = {
      LOFIBOT_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      LOFIBOT_API_KEY: key,
      LOFIBOT_API_MODEL: 'default-model',
      LOFIBOT_WORKER_MODEL_PROFILES: '{"review":{"model":"budget-worker","maxCallsPerTask":2}}',
      LOFIBOT_API_TIMEOUT_MS: '2000',
    }
    const result = await cli(home, env, ['chat', '--worker-model=review', 'fix the login timeout'])
    expect(result.code, result.stderr).toBe(0)
    if (exchangeError) throw exchangeError
    expect(budgetCalls).toBe(1)
    expect(ticketId).toBeDefined()
    const read = Store.openReadOnly(home)
    try {
      expect(read.workerModelCallsReserved(ticketId!)).toBe(2)
      const replacement = read.getDoc<Ticket>('ticket', ticketId!)?.assignments.at(-1)
      expect(replacement).toMatchObject({ id: replacementId, state: 'running' })
      expect(replacement?.report).toBeUndefined()
      expect(read.listJobs()).toEqual([])
    } finally {
      read.close()
    }
    expect(result.stdout).not.toContain('budget exhausted')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 20_000)
