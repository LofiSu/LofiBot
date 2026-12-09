import { expect, test } from 'vitest'
import fs from 'node:fs'
import { Runtime } from '../src/runtime.ts'
import { ScriptedModel } from './scripted-model.ts'
import { tempHome } from './fixtures.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { routineManagementTool } from '../src/harness/routine-tools.ts'

test('routine tool scopes worker and router management before calling host', async () => {
  const runtime = Runtime.create({ home: tempHome(), model: new ScriptedModel(() => ({ text: 'Done' })) })
  const ports = bindRolePorts(runtime.engine)
  const context = { role: 'worker' as const, sessionId: 'worker_ticket_a', ticketId: 'ticket_a', ports: ports.worker }
  try {
  const calls: unknown[] = []
  const tool = routineManagementTool((ticket, args) => { calls.push([ticket, args]); return { committed: true } }, (session, ticket) => { if (session !== 'router' || ticket !== 'ticket_a') throw new Error('wrong shard') })
  expect(tool.roles).toEqual(['router', 'worker'])
  await expect(tool.run({ action: 'list' }, context)).resolves.toEqual({ committed: true })
  await expect(tool.run({ action: 'list', ticketId: 'current' }, context)).resolves.toEqual({ committed: true })
  await expect(tool.run({ action: 'cancel', id: 'brief', ticketId: 'other' }, context)).rejects.toThrow(/current worker/)
  await expect(tool.run({ action: 'list', ticketId: 'ticket_a' }, { role: 'router', sessionId: 'other', ports: ports.router })).rejects.toThrow('wrong shard')
  await expect(tool.run({ action: 'list' }, { role: 'router', sessionId: 'router', ticketId: 'ticket_a', ports: ports.router })).resolves.toEqual({ committed: true })
  await expect(tool.run({ action: 'list', ticketId: 'foreign' }, { role: 'router', sessionId: 'router', ticketId: 'ticket_a', ports: ports.router })).rejects.toThrow('wrong shard')
  await expect(tool.run({ action: 'list' }, { role: 'router', sessionId: 'router', ports: ports.router })).rejects.toThrow(/requires ticketId/)
  expect(calls).toEqual([['ticket_a', { action: 'list' }], ['ticket_a', { action: 'list' }], ['ticket_a', { action: 'list' }]])
  } finally { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})

test('update uses the actual outer routine id without requiring a duplicated nested id', async () => {
  const runtime = Runtime.create({ home: tempHome(), model: new ScriptedModel(() => ({ text: 'Done' })) })
  try {
    const ports = bindRolePorts(runtime.engine)
    const tool = routineManagementTool((_ticket, request) => request, () => {})
    const context = { role: 'worker' as const, sessionId: 'worker_ticket_a', ticketId: 'ticket_a', ports: ports.worker }
    expect(await tool.run({ action: 'update', id: 'daily-brief', spec: { prompt: 'Check sources', at: '16:00', timezone: 'America/New_York' } }, context)).toMatchObject({ action: 'update', id: 'daily-brief', spec: { id: 'daily-brief' } })
    await expect(tool.run({ action: 'update', id: 'daily-brief', spec: { id: 'other', prompt: 'Check sources', everyMinutes: 5 } }, context)).rejects.toThrow(/match/)
  } finally { await runtime.finish(); fs.rmSync(runtime.home, { recursive: true, force: true }) }
})
