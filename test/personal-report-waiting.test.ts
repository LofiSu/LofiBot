import fs from 'node:fs'
import { expect, it } from 'vitest'
import { imTrigger } from '../src/channels/im.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { withSessionRole } from '../src/core/session-role.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import type { Ticket } from '../src/shared/types.ts'
import { freshRuntime, shutdown } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

it.each([undefined, 'ready', 'result'].flatMap(kind => [false, true].map(queued => ({ kind, queued }))))('keeps a follow-up ticket open (kind=$kind, alreadyQueued=$queued)', async ({ kind, queued }) => {
  const runtime = freshRuntime({ model: new ScriptedModel(() => {
    throw new Error('Report delivery should not call the model')
  }) })
  const trigger = imTrigger({ id: 'waiting-task', thread: 'topic/waiting', text: '@lofibot produce a report and check again later' })
  try {
    runtime.engine.receive(trigger)
    const id = runtime.engine.decide(trigger.id, { kind: 'accept', title: 'report', scope: 'report and follow-up', strength: 'explicit', reason: 'test' }).ticketId!
    const ticket = runtime.store.getDoc<Ticket>('ticket', id)!
    runtime.engine.assignmentStarted(id, ticket.assignments[0]!.id, `worker_${id}`)
    runtime.store.scheduleFollowUp({ id: 'check-later', ticketId: id, dueAt: Date.now() - 1, instruction: 'check changes' })
    if (queued) runtime.store.fireDueFollowUps(Date.now(), () => true)
    const tools = new ToolRegistry({ store: runtime.store, ports: bindRolePorts(runtime.engine), env: new LocalEnv(`${runtime.home}/workspaces`), metrics: runtime.metrics,
      redact: String, log: () => {}, scheduleJob: () => {}, routerTurn: async () => {} })
    await withSessionRole('worker', () => tools.invoke({ id: 'report', name: 'report_to_router', args: { text: 'Initial report verified; follow-up scheduled', deliver: true, ...(kind ? { kind } : {}) } },
      { sessionId: `worker_${id}`, role: 'worker', ticketId: id }))
    const waiting = runtime.store.getDoc<Ticket>('ticket', id)!
    expect(waiting.ended).toBeUndefined()
    expect(waiting.assignments.at(-1)?.state).toBe('ended')
    expect(waiting.assignments.at(-1)?.report?.kind).toBe('waiting')
    expect(runtime.engine.recoverInterrupted()).toEqual([])
  } finally { await shutdown(runtime); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})
