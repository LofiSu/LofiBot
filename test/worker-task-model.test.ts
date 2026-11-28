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
