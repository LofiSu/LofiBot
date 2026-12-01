import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpAnthropic, HttpOpenAI, type Completion, type ToolCall } from '../src/harness/model.ts'
import { runTurn } from '../src/harness/loop.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import { Store } from '../src/store/sqlite.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'

const request = { role: 'worker' as const, messages: [], tools: [] }
const valid = { id: 'one', name: 'bash', args: { command: 'fixture' } }
afterEach(() => vi.unstubAllGlobals())

function wire(provider: string, calls: unknown) {
  if (provider === 'openai') return { choices: [{ message: { tool_calls: Array.isArray(calls)
    ? calls.map(call => ({ id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } })) : calls } }] }
  return { content: Array.isArray(calls) ? calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })) : calls }
}

describe.each(['openai', 'anthropic'])('%s tool-call protocol', provider => {
  const model = () => provider === 'openai'
    ? new HttpOpenAI('https://fixture.invalid', 'fixture', 'fixture')
    : new HttpAnthropic('https://fixture.invalid', 'fixture', 'fixture')
  it.each([null, [], 'private-sentinel', 42])('rejects non-object arguments %j', async args => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wire(provider, [{ ...valid, args }]))))
    await expect(model().complete(request)).rejects.toMatchObject({ code: 'INVALID_TOOL_CALLS' })
  })
  it.each([{ id: '' }, { id: ' ' }, { name: '' }, { name: ' ' }])('rejects invalid envelope %j', async patch => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wire(provider, [{ ...valid, ...patch }]))))
    await expect(model().complete(request)).rejects.toMatchObject({ code: 'INVALID_TOOL_CALLS' })
  })
  it('rejects duplicate IDs instead of selecting a partial batch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wire(provider, [valid, { ...valid, args: { command: 'second' } }]))))
    await expect(model().complete(request)).rejects.toMatchObject({ code: 'DUPLICATE_TOOL_CALL' })
  })
  it('rejects a mixed valid/invalid batch without returning the valid prefix', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wire(provider, [valid, { ...valid, id: 'two', args: null }]))))
    await expect(model().complete(request)).rejects.toMatchObject({ code: 'INVALID_TOOL_CALLS' })
  })
  it('preserves a valid batch and its argument values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(wire(provider, [valid]))))
    await expect(model().complete(request)).resolves.toMatchObject({ toolCalls: [valid] })
  })
})

it('rejects malformed JSON arguments without exposing the payload', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { tool_calls: [
    { id: 'one', function: { name: 'bash', arguments: 'private-sentinel{' } },
  ] } }] })))
  const error = await new HttpOpenAI('https://fixture.invalid', 'fixture', 'fixture').complete(request).catch(error => error)
  expect(error).toMatchObject({ code: 'INVALID_TOOL_CALLS' })
  expect(String(error)).not.toContain('private-sentinel')
})

async function harness(completions: Completion[], repeatTurn = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-protocol-'))
  const store = new Store(home)
  let effects = 0
  const tools = new ToolRegistry({ store, metrics: new Metrics(home), ports: {} as RolePorts,
    env: { bash: async () => { effects++; return { code: 0, stdout: '', stderr: '' } } } as unknown as EnvPort,
    redact: text => text, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {} })
  const journal = new SessionJournal(path.join(home, 'sessions'), store, () => {})
  let index = 0
  const model = { name: 'protocol-fixture', classify: () => ({ pass: true, strength: 'explicit' as const, reason: 'fixture' }),
    complete: async () => completions[index++] ?? { text: 'done' } }
  const input = { model, tools, journal, metrics: new Metrics(home), redact: (text: string) => text,
    log: () => {}, session: { id: 'worker_fixture', role: 'worker' as const }, prompt: 'fixture', maxSteps: 4 }
  try {
    await runTurn(input)
    if (repeatTurn) { index = 0; await runTurn(input) }
    return { effects, entries: journal.history(input.session.id) }
  } finally { store.close(); fs.rmSync(home, { recursive: true, force: true }) }
}

it('rejects a duplicate batch from any model before executing or journaling its calls', async () => {
  const result = await harness([{ toolCalls: [valid, valid] }])
  expect(result.effects).toBe(0)
  expect(result.entries.some(entry => entry.toolCalls?.length)).toBe(false)
  expect(result.entries).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'error', code: 'DUPLICATE_TOOL_CALL' })]))
})

it('rejects a malformed batch from any model before executing the valid prefix', async () => {
  const malformed = { ...valid, id: 'two', args: null } as unknown as ToolCall
  const result = await harness([{ toolCalls: [valid, malformed] }])
  expect(result.effects).toBe(0)
  expect(result.entries.some(entry => entry.toolCalls?.length)).toBe(false)
})

it('rejects a repeated call ID across steps without executing other calls in that response', async () => {
  const result = await harness([{ toolCalls: [valid] }, { toolCalls: [{ ...valid, id: 'two' }, valid] }])
  expect(result.effects).toBe(1)
  expect(result.entries.filter(entry => entry.role === 'tool')).toHaveLength(1)
})

it('allows independent turns to reuse a provider call ID', async () => {
  const result = await harness([{ toolCalls: [valid] }, { text: 'done' }], true)
  expect(result.effects).toBe(2)
})
