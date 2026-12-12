import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { runTurn } from '../src/harness/loop.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { ScriptedModel } from './scripted-model.ts'

test.each([false, true])('does not silently finish after dispatch failure and a promise-only response (recovers=%s)', async recovers => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-dispatch-recovery-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {}, env: {} as never })
  const invoke = vi.spyOn(tools, 'invoke').mockRejectedValueOnce(new Error('Unknown thread key; use im:conversation')).mockResolvedValue({ decision: 'accept', ticketId: 'work-created' })
  let calls = 0
  const model = new ScriptedModel(request => {
    calls++
    if (calls === 1) return { toolCalls: [{ id: 'dispatch-bad', name: 'dispatch_work', args: { thread: 'conversation' } }] }
    if (calls === 2) return { text: 'I will retry using the correct thread.' }
    if (calls === 3 && recovers) {
      expect(request.messages.at(-1)?.content).toContain('TOOL_RECOVERY_REQUIRED')
      return { toolCalls: [{ id: 'dispatch-fixed', name: 'dispatch_work', args: { thread: 'im:conversation' } }] }
    }
    return { text: 'Done' }
  })
  try {
    const operation = runTurn({ model, tools, journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), metrics: runtime.metrics, redact: String, log: () => {}, session: { id: 'router', role: 'router' }, prompt: 'Dispatch the owner task' })
    if (recovers) { await operation; expect(invoke).toHaveBeenCalledTimes(2) }
    else await expect(operation).rejects.toThrow(/dispatch.*unfinished/i)
    expect(calls).toBeGreaterThanOrEqual(3)
  } finally { vi.restoreAllMocks(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('allows a delivered failure explanation after recovery without replaying a failed dispatch', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-dispatch-recovery-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {}, env: {} as never })
  const invoke = vi.spyOn(tools, 'invoke').mockRejectedValueOnce(new Error('Unknown destination')).mockResolvedValue({ sent: true })
  let calls = 0
  const model = new ScriptedModel(() => {
    calls++
    if (calls === 1) return { toolCalls: [{ id: 'bad', name: 'dispatch_work', args: {} }] }
    if (calls === 3) return { toolCalls: [{ id: 'explain', name: 'reply_user', args: { text: 'Could not dispatch because destination is unknown.' } }] }
    return { text: 'Cannot continue' }
  })
  try {
    await runTurn({ model, tools, journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), metrics: runtime.metrics, redact: String, log: () => {}, session: { id: 'router', role: 'router' }, prompt: 'Dispatch this task' })
    expect(invoke.mock.calls.map(call => call[0].name)).toEqual(['dispatch_work', 'reply_user'])
  } finally { vi.restoreAllMocks(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('stops the Router turn after a successful standalone reply_user', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-reply-terminal-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  const tools = runtime['tools']
  let calls = 0
  const model = new ScriptedModel(() => {
    calls++
    if (calls === 1) return { toolCalls: [{ id: 'reply', name: 'reply_user', args: { text: '4' } }] }
    throw new Error('the Router must not call the model after reply_user')
  })
  const invoke = vi.spyOn(tools, 'invoke').mockResolvedValue({ sent: true })
  try {
    await runTurn({ model, tools, journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), metrics: runtime.metrics, redact: String, log: () => {}, session: { id: 'router', role: 'router' }, prompt: 'Answer 2+2' })
    expect(calls).toBe(1)
    expect(invoke).toHaveBeenCalledOnce()
  } finally { vi.restoreAllMocks(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})


test('a resolved non-dispatch decision cannot clear an unfinished dispatch', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-dispatch-recovery-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), metrics: runtime.metrics, redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {}, env: {} as never })
  vi.spyOn(tools, 'invoke').mockResolvedValue({ decision: 'ignore', ticketId: undefined })
  let calls = 0
  const model = new ScriptedModel(() => ++calls === 1 ? { toolCalls: [{ id: 'dispatch', name: 'dispatch_work', args: {} }] } : { text: 'I will handle it' })
  try {
    await expect(runTurn({ model, tools, journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), metrics: runtime.metrics, redact: String, log: () => {}, session: { id: 'router', role: 'router' }, prompt: 'Dispatch task' })).rejects.toThrow(/dispatch.*unfinished/i)
  } finally { vi.restoreAllMocks(); await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('asks the model to regenerate malformed tool arguments before ending the turn', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-malformed-recovery-'))
  const runtime = Runtime.create({ home, model: new ScriptedModel(() => ({ text: 'Done' })) })
  let calls = 0
  const model = new ScriptedModel(request => {
    calls++
    if (calls === 1) return { text: '[model] malformed tool arguments ignored', toolCalls: [], malformedToolCalls: true }
    expect(request.messages.at(-1)?.content).toContain('MALFORMED_TOOL_ARGUMENTS')
    return { text: 'Recovered' }
  })
  try {
    await runTurn({ model, tools: runtime['tools'], journal: new SessionJournal(path.join(home, 'sessions'), runtime.store, () => {}), metrics: runtime.metrics, redact: String, log: () => {}, session: { id: 'router', role: 'router' }, prompt: 'Complete the task' })
    expect(calls).toBe(2)
  } finally { await runtime.finish(); fs.rmSync(home, { recursive: true, force: true }) }
})
