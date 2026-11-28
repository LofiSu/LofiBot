import { createHash } from 'node:crypto'
import type { WorkflowStore } from '../store/workflows.ts'

interface Transition { from: string; event: string; to: string }
interface Statechart {
  initial: string
  states: string[]
  terminal: string[]
  transitions: Transition[]
  mustReach: string[]
  mustAvoid: string[]
  mustTerminate: boolean
}

export const MAX_STATECHART_BYTES = 256 * 1024

export function workflowStepStatechartTrace(history: NonNullable<ReturnType<WorkflowStore['stepAttemptsForTrace']>>) {
  const transitions: Transition[] = []
  let state = 'ready'
  const events = { waiting: 'wait', failed: 'fail', succeeded: 'succeed', cancelled: 'cancel', expired: 'expire' }
  for (const [index, attempt] of history.attempts.entries()) {
    transitions.push({ from: state, event: 'claim', to: 'running' })
    const status = attempt.status
    state = status
    if (status === 'running') {
      if (index !== history.attempts.length - 1) throw new Error('workflow step has an unfinished earlier attempt')
      continue
    }
    const event = events[status]
    if (!event) throw new Error('workflow step has an unsupported attempt outcome')
    transitions.push({ from: 'running', event, to: state })
  }
  const completed = state === history.status && (state === 'succeeded' || state === 'failed' || state === 'cancelled')
  return { version: 1, completed, transitions }
}

const identifier = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/
const fields = ['version', 'initial', 'states', 'terminal', 'transitions', 'mustReach', 'mustAvoid', 'mustTerminate']

function statechart(value: unknown): Statechart {
  const invalid = () => new Error('invalid version 1 statechart')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const row = value as Record<string, unknown>
  if (Object.keys(row).some(key => !fields.includes(key)) || row.version !== 1) throw invalid()
  const names = (items: unknown): string[] => {
    if (!Array.isArray(items) || items.length > 100 || items.some(item => typeof item !== 'string' || !identifier.test(item))
      || new Set(items).size !== items.length) throw invalid()
    return items
  }
  const states = names(row.states)
  const known = new Set(states)
  const state = (item: unknown): item is string => typeof item === 'string' && known.has(item)
  const terminal = row.terminal === undefined ? [] : names(row.terminal)
  const mustReach = row.mustReach === undefined ? [] : names(row.mustReach)
  const mustAvoid = row.mustAvoid === undefined ? [] : names(row.mustAvoid)
  if ((row.mustTerminate !== undefined && typeof row.mustTerminate !== 'boolean') || !state(row.initial) || [...terminal, ...mustReach, ...mustAvoid].some(item => !state(item))
    || !Array.isArray(row.transitions) || row.transitions.length > 1000) throw invalid()
  const seen = new Set<string>()
  const transitions = row.transitions.map((item: unknown): Transition => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid()
    const { from, event, to } = item as Record<string, unknown>
    if (Object.keys(item).length !== 3 || !state(from) || !state(to)
      || typeof event !== 'string' || !identifier.test(event) || terminal.includes(from)) throw invalid()
    const key = JSON.stringify([from, event, to])
    if (seen.has(key)) throw invalid()
    seen.add(key)
    return { from, event, to }
  })
  return { initial: row.initial, states, terminal, transitions, mustReach, mustAvoid, mustTerminate: row.mustTerminate === true }
}

function findReachableCycle(initial: string, outgoing: ReadonlyMap<string, readonly Transition[]>) {
  const active = new Map<string, number>()
  const completed = new Set<string>()
  const path: Transition[] = []
  function visit(state: string): Transition[] | undefined {
    active.set(state, path.length)
    for (const edge of outgoing.get(state) ?? []) {
      const start = active.get(edge.to)
      if (start !== undefined) return [...path.slice(start), edge]
      if (completed.has(edge.to)) continue
      path.push(edge)
      const cycle = visit(edge.to)
      if (cycle) return cycle
      path.pop()
    }
    active.delete(state)
    completed.add(state)
  }
  return visit(initial)
}

function readJson(source: Buffer, kind: 'model' | 'trace'): unknown {
  if (source.length < 1 || source.length > MAX_STATECHART_BYTES) {
    throw new Error(`statechart ${kind} file must be between 1 and ${MAX_STATECHART_BYTES} bytes`)
  }
  try { return JSON.parse(source.toString('utf8')) } catch { throw new Error(`statechart ${kind} file must contain JSON`) }
}

function compareTrace(source: Buffer, model: Statechart) {
  const raw = readJson(source, 'trace')
  const invalid = () => new Error('invalid version 1 statechart trace')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid()
  const trace = raw as Record<string, unknown>
  if (Object.keys(trace).some(key => !['version', 'completed', 'transitions'].includes(key)) || trace.version !== 1
    || (trace.completed !== undefined && typeof trace.completed !== 'boolean')
    || !Array.isArray(trace.transitions) || trace.transitions.length > 1000) throw invalid()
  const recorded = trace.transitions.map((item: unknown): Transition => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 3) throw invalid()
    const { from, event, to } = item as Record<string, unknown>
    if (typeof from !== 'string' || !identifier.test(from) || typeof event !== 'string' || !identifier.test(event)
      || typeof to !== 'string' || !identifier.test(to)) throw invalid()
    return { from, event, to }
  })
  const allowed = new Set(model.transitions.map(({ from, event, to }) => JSON.stringify([from, event, to])))
  const digest = createHash('sha256').update(source).digest('hex')
  let state = model.initial
  for (const [index, observed] of recorded.entries()) {
    if (observed.from !== state || !allowed.has(JSON.stringify([observed.from, observed.event, observed.to]))) {
      return { digest, ok: false, checked: index, state,
        failure: { kind: observed.from !== state ? 'discontinuous-trace' : 'undeclared-transition', index, observed } }
    }
    state = observed.to
  }
  return trace.completed && !model.terminal.includes(state)
    ? { digest, ok: false, checked: recorded.length, state, failure: { kind: 'completed-outside-terminal', index: recorded.length } }
    : { digest, ok: true, checked: recorded.length, state }
}

export function verifyStatechart(source: Buffer, recordedTrace?: Buffer) {
  const model = statechart(readJson(source, 'model'))
  const outgoing = new Map(model.states.map(id => [id, [] as Transition[]]))
  for (const edge of model.transitions) outgoing.get(edge.from)!.push(edge)
  const reached = [model.initial]
  const predecessor = new Map<string, Transition | undefined>([[model.initial, undefined]])
  for (const from of reached) {
    for (const edge of outgoing.get(from)!) {
      if (predecessor.has(edge.to)) continue
      predecessor.set(edge.to, edge)
      reached.push(edge.to)
    }
  }
  const pathTo = (target: string) => {
    const path: Transition[] = []
    for (let edge = predecessor.get(target); edge; edge = predecessor.get(edge.from)) path.push(edge)
    return path.reverse()
  }
  const cycle = model.mustTerminate ? findReachableCycle(model.initial, outgoing) : undefined
  const cycleStart = cycle?.[0]?.from
  const violations = [
    ...(cycle && cycleStart !== undefined ? [{
      kind: 'nonterminating-cycle', target: cycleStart, path: pathTo(cycleStart), cycle,
    }] : []),
    ...model.mustReach.filter(target => !predecessor.has(target)).map(target => ({ kind: 'unreachable-target', target })),
    ...model.mustAvoid.filter(target => predecessor.has(target)).map(target => ({
      kind: 'forbidden-state', target, path: pathTo(target),
    })),
    ...reached.filter(target => !model.terminal.includes(target) && outgoing.get(target)!.length === 0).map(target => ({
      kind: 'deadlock', target, path: pathTo(target),
    })),
  ]
  const aliases = new Map(model.states.map((id, index) => [id, `state${index + 1}`]))
  const diagram = [
    'stateDiagram-v2',
    ...model.states.map(id => `  state "${id}" as ${aliases.get(id)}`),
    `  [*] --> ${aliases.get(model.initial)}`,
    ...model.transitions.map(({ from, event, to }) => `  ${aliases.get(from)} --> ${aliases.get(to)}: ${event}`),
    ...model.terminal.map(id => `  ${aliases.get(id)} --> [*]`),
  ].join('\n')
  const trace = recordedTrace ? compareTrace(recordedTrace, model) : undefined
  return {
    version: 1,
    digest: createHash('sha256').update(source).digest('hex'),
    initial: model.initial,
    reached,
    ok: violations.length === 0 && (trace?.ok ?? true),
    ...(trace && { trace }),
    violations,
    diagram,
  }
}
