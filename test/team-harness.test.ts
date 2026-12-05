import { afterEach, describe, expect, it } from 'vitest'
import { cliTrigger } from '../src/channels/index.ts'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import { ruleClassify, type SemanticHit } from '../src/ingress/filter.ts'
import type { Completion, Model } from '../src/harness/model.ts'
import { workerSessionId } from '../src/harness/session.ts'
import type { TeamRecord } from '../src/harness/team.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { shutdown, tempHome } from './fixtures.ts'

/**
 * Deterministic harness-integrated Team path. No network: a tiny scripted
 * Model stands in for the ReAct turn so the scheduleJob -> TEAM_MEMBER_DONE ->
 * aggregate wiring runs without MockModel or a live API. The live counterpart
 * lives in team-live.test.ts.
 */
const scriptedModel: Model = {
  name: 'TeamHarnessScript',
  classify(trigger: Trigger): SemanticHit {
    return ruleClassify(trigger)
  },
  async complete(): Promise<Completion> {
    return { text: 'ok' }
  },
}

let runtime: Runtime | undefined

afterEach(async () => {
  if (runtime) await shutdown(runtime)
  runtime = undefined
})

describe('T14 Team harness integration', () => {
  it('spawn_team path: member jobs settle into a completed team without Router events', async () => {
    runtime = Runtime.create({
      home: tempHome(),
      model: scriptedModel,
      jobDelayMs: 5,
      watchdogIntervalMs: 60_000,
    })

    // A real trigger creates a ticket + worker session, then the worker path
    // spawns a team whose members are opaque to the Router.
    expect(runtime.ingest(cliTrigger({
      id: 'team_harness_trigger',
      text: 'please investigate the login timeout',
    }))).toBe('stored')
    const ticket = runtime.store.listDocs<Ticket>('ticket')[0]!
    const sessionId = workerSessionId(ticket.id)

    const team = runtime.teams.spawnTeam({
      parentSessionId: sessionId,
      ticketId: ticket.id,
      members: [{ name: 'research', task: 'Research the supplied text.' }, { name: 'coder', role: 'implementer', task: 'Draft a local text fix.' }],
    })
    for (const member of team.members) {
      runtime.harness.scheduleJob({ id: member.jobId, sessionId, ticketId: ticket.id })
    }
    await runtime.jobsSettled()

    const log = runtime.log.text()
    expect(log).toContain('[team] member done')
    expect(log).toContain(`teamId=${team.id}`)

    const done = runtime.teams.getTeam(team.id)!
    expect(done.completedAt).toBeTruthy()
    expect(done.members.every(member => member.status === 'succeeded')).toBe(true)
    expect(done.members.every(member => member.report === 'ok')).toBe(true)

    const aggregate = runtime.teams.aggregateReport(team.id)
    expect(aggregate).toContain('research')
    expect(aggregate).toContain('coder')

    // Router stays blind: member completions produce no domain events.
    expect(runtime.store.listEvents().filter(event => String(event.type).includes('team'))).toHaveLength(0)

    // Team rows are persisted so an offline CLI / restart can still read them.
    const persisted = runtime.store.listDocs<TeamRecord>('team')
    expect(persisted).toHaveLength(1)
    expect(persisted[0]!.id).toBe(team.id)
    expect(persisted[0]!.completedAt).toBeTruthy()
    expect(persisted[0]!.members.every(member => member.status === 'succeeded')).toBe(true)
  })

  it('complete_team leaves unfinished member jobs running', async () => {
    runtime = Runtime.create({
      home: tempHome(),
      model: scriptedModel,
      jobDelayMs: 5,
      watchdogIntervalMs: 60_000,
    })
    const sessionId = 'worker_team_complete'
    const ticketId = 't_team_complete'
    const team = runtime.teams.spawnTeam({
      parentSessionId: sessionId,
      ticketId,
      members: [{ name: 'alpha' }, { name: 'beta' }],
    })
    const done = runtime.teams.completeTeam(team.id)!
    expect(done.completedAt).toBeUndefined()
    expect(done.members.every(member => member.status === 'running')).toBe(true)
    expect(runtime.store.listJobs().every(job => job.status === 'running')).toBe(true)
    expect(runtime.store.listDocs<TeamRecord>('team')[0]!.completedAt).toBeUndefined()
  })

  it('complete_team does not replace actual scheduled member work with manufactured success', async () => {
    runtime = Runtime.create({
      home: tempHome(),
      model: scriptedModel,
      jobDelayMs: 5,
      watchdogIntervalMs: 60_000,
    })
    expect(runtime.ingest(cliTrigger({
      id: 'team_complete_scheduled',
      text: 'please investigate the login timeout',
    }))).toBe('stored')
    const ticket = runtime.store.listDocs<Ticket>('ticket')[0]!
    const sessionId = workerSessionId(ticket.id)
    const team = runtime.teams.spawnTeam({
      parentSessionId: sessionId,
      ticketId: ticket.id,
      members: [{ name: 'alpha', task: 'Analyze alpha.' }, { name: 'beta', task: 'Analyze beta.' }],
    })
    for (const member of team.members) {
      runtime.harness.scheduleJob({ id: member.jobId, sessionId, ticketId: ticket.id })
    }
    expect(runtime.teams.completeTeam(team.id)?.completedAt).toBeUndefined()
    await runtime.jobsSettled()

    const bodies = runtime.store.listMessages().map(message => message.body).join('\n')
    expect(bodies).toContain('TEAM_MEMBER_DONE')
    expect(runtime.store.listJobs().every(job => job.status === 'succeeded')).toBe(true)
    const done = runtime.teams.getTeam(team.id)!
    expect(done.members.every(member => member.report === 'ok')).toBe(true)
  })

  it('spawn_team rejects malformed member payloads with clear errors', async () => {
    runtime = Runtime.create({
      home: tempHome(),
      model: scriptedModel,
      jobDelayMs: 5,
      watchdogIntervalMs: 60_000,
    })
    const tools = new ToolRegistry({
      store: runtime.store,
      ports: bindRolePorts(runtime.engine),
      env: new LocalEnv(`${runtime.home}/workspaces`),
      metrics: runtime.metrics,
      redact: text => text,
      log: () => {},
      scheduleJob: () => {},
      routerTurn: async () => {},
      teams: runtime.teams,
      childJobsEnabled: true,
    })
    const ctx = { sessionId: 'worker_parse', role: 'worker' as const, ticketId: 't_parse' }
    await expect(tools.invoke(
      { id: 'p1', name: 'spawn_team', args: { members: '{"name":"a"}' } },
      ctx,
    )).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await expect(tools.invoke(
      { id: 'p2', name: 'spawn_team', args: { members: '[null]' } },
      ctx,
    )).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await expect(tools.invoke(
      { id: 'p3', name: 'spawn_team', args: { members: '[not-json' } },
      ctx,
    )).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    expect(runtime.store.listJobs()).toHaveLength(0)
  })

  it('scopes team_status and complete_team to the owning worker session', async () => {
    runtime = Runtime.create({
      home: tempHome(),
      model: scriptedModel,
      jobDelayMs: 5,
      watchdogIntervalMs: 60_000,
    })
    const team = runtime.teams.spawnTeam({
      parentSessionId: 'worker_owner',
      ticketId: 't_owner',
      members: [{ name: 'alpha' }],
    })
    const tools = new ToolRegistry({
      store: runtime.store,
      ports: bindRolePorts(runtime.engine),
      env: new LocalEnv(`${runtime.home}/workspaces`),
      metrics: runtime.metrics,
      redact: text => text,
      log: () => {},
      scheduleJob: () => {},
      routerTurn: async () => {},
      teams: runtime.teams,
    })
    const attacker = { sessionId: 'worker_attacker', role: 'worker' as const, ticketId: 't_owner' }
    expect(await tools.invoke(
      { id: 's1', name: 'team_status', args: { teamId: team.id } },
      attacker,
    )).toEqual({ found: false, teamId: team.id })
    expect(await tools.invoke(
      { id: 'c1', name: 'complete_team', args: { teamId: team.id } },
      attacker,
    )).toEqual({ found: false, teamId: team.id })
    expect(runtime.teams.getTeam(team.id)?.completedAt).toBeUndefined()

    const otherTicket = { sessionId: 'worker_owner', role: 'worker' as const, ticketId: 't_other' }
    expect(await tools.invoke(
      { id: 's2', name: 'team_status', args: { teamId: team.id } },
      otherTicket,
    )).toEqual({ found: false, teamId: team.id })

    const owner = { sessionId: 'worker_owner', role: 'worker' as const, ticketId: 't_owner' }
    const status = await tools.invoke(
      { id: 's3', name: 'team_status', args: { teamId: team.id } },
      owner,
    ) as { found: boolean }
    expect(status.found).toBe(true)
  })
})
