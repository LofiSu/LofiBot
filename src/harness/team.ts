import { createChildJob, parseChildJobInput } from './jobs.ts'
import type { JobRow } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'

export interface TeamMemberSpec {
  name: string
  role?: string
  task?: string
  inputs?: string[]
}

export interface TeamMember {
  jobId: string
  name: string
  role: string
  status: JobRow['status']
  report?: string
}

export interface TeamRecord {
  id: string
  parentSessionId: string
  ticketId: string
  members: TeamMember[]
  createdAt: string
  completedAt?: string
}

/** A single spawn call can create this many jobs; reject larger model-supplied lists. */
export const MAX_TEAM_MEMBERS = 8

const MAX_LABEL_LENGTH = 80
/** Names and roles are persisted and printed; reject newlines and terminal escapes. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

function labelOf(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`spawnTeam ${what} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`spawnTeam ${what} must not be blank`)
  if (trimmed.length > MAX_LABEL_LENGTH) {
    throw new Error(`spawnTeam ${what} is too long (max ${MAX_LABEL_LENGTH})`)
  }
  if (CONTROL_CHARS.test(trimmed)) throw new Error(`spawnTeam ${what} contains control characters`)
  return trimmed
}

/** Compact one-line topology: member names, roles, and statuses only. */
export function describeTopologyOf(team: TeamRecord): string {
  return team.members.map(m => `${m.name} (${m.role}, ${m.status})`).join('; ')
}

/** Full aggregate report: one line per member with its optional report. */
export function aggregateReportOf(team: TeamRecord): string {
  return team.members
    .map(m => `- ${m.name}(${m.role}): ${m.status}${m.report ? ` — ${m.report}` : ''}`)
    .join('\n')
}

/**
 * Worker-internal Team (PLAN T14). Router only sees the parent Assignment report;
 * member job completions stay inside the parent worker session.
 */
export class TeamRegistry {
  private readonly teams = new Map<string, TeamRecord>()
  private readonly jobToTeam = new Map<string, string>()

  constructor(private readonly store: Store) {}

  spawnTeam(input: {
    parentSessionId: string
    ticketId: string
    members: TeamMemberSpec[]
  }): TeamRecord {
    if (!Array.isArray(input.members) || input.members.length === 0) {
      throw new Error('spawnTeam needs at least one member')
    }
    if (input.members.length > MAX_TEAM_MEMBERS) {
      throw new Error(`spawnTeam supports at most ${MAX_TEAM_MEMBERS} members`)
    }
    const specs: { name: string; role: string; task?: string; inputs?: string[] }[] = []
    const names = new Set<string>()
    for (const raw of input.members as unknown[]) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('spawnTeam member must be an object with a name')
      }
      const spec = raw as TeamMemberSpec
      const name = labelOf(spec.name, 'member name')
      if (names.has(name)) throw new Error(`spawnTeam duplicate member: ${name}`)
      names.add(name)
      const role = spec.role === undefined ? 'member' : labelOf(spec.role, `role for ${name}`)
      const task = spec.task === undefined ? undefined : parseChildJobInput({...spec,name})
      specs.push({ name, role, ...(task ? {task:task.task,inputs:task.inputs} : {}) })
    }
    const created = this.store.atomic(() => {
    const id = `team_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const members: TeamMember[] = specs.map(spec => {
      const job = spec.task === undefined ? this.store.createJob({
        sessionId: input.parentSessionId, ticketId: input.ticketId, name: `team:${spec.name}`,
      }) : createChildJob(this.store, {sessionId:input.parentSessionId,ticketId:input.ticketId}, {name:spec.name,task:spec.task,inputs:spec.inputs})
      return {
        jobId: job.id,
        name: spec.name,
        role: spec.role,
        status: 'running',
      }
    })
    const team: TeamRecord = {
      id,
      parentSessionId: input.parentSessionId,
      ticketId: input.ticketId,
      members,
      createdAt: new Date().toISOString(),
    }
    this.persist(team)
    return team
    })
    this.hydrate(created)
    return created
  }

  getTeam(teamId: string): TeamRecord | undefined {
    const team = this.cached(teamId)
    if (!team) return undefined
    this.synchronize(team)
    return { ...team, members: team.members.map(m => ({ ...m })) }
  }

  describeTopology(teamId: string): string {
    const team = this.getTeam(teamId)
    return team ? describeTopologyOf(team) : ''
  }

  teamIdForJob(jobId: string): string | undefined {
    const known = this.jobToTeam.get(jobId)
    if (known) return known
    // A fresh process has no mapping yet; recover it from the persisted team rows.
    for (const row of this.store.listDocs<TeamRecord>('team')) {
      if (row.members?.some(member => member.jobId === jobId)) {
        this.hydrate(row)
        return row.id
      }
    }
    return undefined
  }

  reportFromMember(jobId: string, report: string, status: JobRow['status'] = 'succeeded'): TeamRecord | undefined {
    const teamId = this.teamIdForJob(jobId)
    if (!teamId) return undefined
    const team = this.cached(teamId)
    if (!team) return undefined
    // Terminal job facts are immutable. A recovered execution may still fill
    // its missing report, but a late report cannot overwrite a recorded result.
    const member = team.members.find(m => m.jobId === jobId)
    if (!member) return undefined
    this.store.completeJob(jobId, status)
    member.status = this.store.getJob(jobId)?.status ?? status
    if (member.status === status && member.report === undefined) member.report = report
    if (!team.completedAt && team.members.every(m => m.status !== 'running')) {
      team.completedAt = new Date().toISOString()
    }
    this.persist(team)
    return this.getTeam(teamId)
  }

  completeTeam(teamId: string): TeamRecord | undefined {
    const team = this.cached(teamId)
    if (!team) return undefined
    this.synchronize(team)
    if (team.members.some(member => member.status === 'running')) return this.getTeam(teamId)
    if (!team.completedAt) team.completedAt = new Date().toISOString()
    this.persist(team)
    return this.getTeam(teamId)
  }

  aggregateReport(teamId: string): string {
    const team = this.getTeam(teamId)
    return team ? aggregateReportOf(team) : ''
  }

  /** Every team the store has recorded, in creation order. */
  listTeams(): TeamRecord[] {
    return this.store.listDocs<TeamRecord>('team').map(team => { this.synchronize(team); return team })
  }

  /** Teams spawned under one ticket, in creation order. */
  teamsForTicket(ticketId: string): TeamRecord[] {
    return this.listTeams().filter(team => team.ticketId === ticketId)
  }

  /** Teams spawned under one worker session, in creation order. */
  teamsForSession(sessionId: string): TeamRecord[] {
    return this.listTeams().filter(team => team.parentSessionId === sessionId)
  }

  /** Index a persisted row into the in-memory maps on first use after a restart. */
  private hydrate(team: TeamRecord): TeamRecord {
    this.teams.set(team.id, team)
    for (const member of team.members) this.jobToTeam.set(member.jobId, team.id)
    return team
  }

  private cached(teamId: string): TeamRecord | undefined {
    const inMemory = this.teams.get(teamId)
    if (inMemory) return inMemory
    const stored = this.store.getDoc<TeamRecord>('team', teamId)
    return stored ? this.hydrate(stored) : undefined
  }

  private synchronize(team: TeamRecord): void {
    for (const member of team.members) {
      const status = this.store.getJob(member.jobId)?.status
      if (status && status !== member.status) member.status = status
    }
    if (!team.completedAt && team.members.every(member => member.status !== 'running')) {
      team.completedAt = new Date().toISOString()
    }
  }

  /** Persist the team row so a restart (or an offline CLI) can still read it. */
  private persist(team: TeamRecord): void {
    this.store.putDoc('team', team.id, team)
  }
}
