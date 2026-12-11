import fs from 'node:fs'
import { withSessionRole } from '../core/session-role.ts'
import type { AgentCliConfig, AgentCliEvent, AgentCliRunner, AgentCliSessionInfo } from '../env/agent-cli.ts'
import { relatedTickets } from '../core/correlation.ts'
import { triggerRef } from '../memory/graph.ts'
import { normalizeTraceCarrier, type TraceCarrier } from '../shared/trace.ts'
import type { Ticket, Trigger } from '../shared/types.ts'
import type { Store } from '../store/sqlite.ts'
import { workerSessionId } from './session.ts'
import type { ToolRegistry } from './tools.ts'
import type { AgentTracing } from './tracing.ts'

/**
 * Agent CLI Worker backend: one resumable Claude Code / Codex session per ticket.
 *
 * The Router stays the only voice to the owner. The CLI session runs detached in the
 * background; when a turn ends, its final message goes through the same
 * `report_to_router` gate as a built-in Worker, so the gate still decides whether the
 * owner hears it and "reported once" survives restarts.
 *
 * Not available to a CLI Worker (the CLI has no LofiBot tools): request_approval,
 * schedule_follow_up and memory tools. The CLI reads the owner's own agents.md and skills.
 */
export interface CliWorkerOptions {
  runner: AgentCliRunner
  config: AgentCliConfig
  workspace: (ticketId: string) => string
  store: Store
  tools: ToolRegistry
  tracing?: AgentTracing
  redact: (text: string) => string
  log: (line: string) => void
  assignmentStarted: (ticketId: string, assignmentId: string, sessionId: string) => void
  assignmentPlaced: (ticketId: string, assignmentId: string, node: string) => void
}

export const MARKET_PREFIX = 'LOFIBOT_MARKET:'
/** Thrown inside the turn span so a failed turn is recorded as an ERROR span; carries the session info on. */
class CliTurnFailure extends Error {
  constructor(readonly info: AgentCliSessionInfo) { super(info.error ?? 'Agent CLI turn failed') }
}
const MAX_REPORT_CHARS = 20_000
const MAX_SPILL_CHARS = 60_000

/** Last `LOFIBOT_MARKET:` line of a final message, and the message without it. */
export function parseMarketMarker(text: string): { body: string; outcome?: 'report' | 'source-failure' | 'none'; date?: string } {
  const lines = text.replace(/\s+$/, '').split('\n')
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 3); index--) {
    const match = /^\s*LOFIBOT_MARKET:\s*(report\s+\d{4}-\d{2}-\d{2}|source-failure|none)\s*$/i.exec(lines[index]!)
    if (!match) continue
    const [kind, date] = match[1]!.toLowerCase().split(/\s+/)
    const body = [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n').trim()
    return { body, outcome: kind as 'report' | 'source-failure' | 'none', ...(date ? { date } : {}) }
  }
  return { body: text.trim() }
}

export class CliWorkers {
  private readonly attached = new Set<string>()
  private readonly scheduled = new Set<string>()
  /** Each ticket's attached turn, through its report to the Router. */
  private readonly turns = new Map<string, Promise<void>>()
  constructor(private readonly o: CliWorkerOptions) {}

  private reported(ticketId: string, turn: number): boolean { return !!this.o.store.getDoc('agent_cli_reported', `${ticketId}:${turn}`) }
  private market(ticket: Ticket): boolean {
    const origin = this.o.store.getDoc<Trigger>('trigger', ticket.originTriggerId)
    const provenance = origin && this.o.store.getDoc<{ routineId: string }>('scheduled_routine_origin', origin.id)
    return !!provenance && !!this.o.store.getDoc('market_close_preset', provenance.routineId)
  }

  /** What the owner asked, in full. The brief alone can be a clipped preview. */
  private request(ticket: Ticket): string {
    const origin = this.o.store.getDoc<Trigger>('trigger', ticket.originTriggerId)
    let text = origin?.text ?? ''
    if (origin?.human) {
      const self = triggerRef(origin.id)
      const spillId = origin.meta?.spillId
      if (typeof spillId === 'string' && origin.refs?.some(ref => ref.kind === self.kind && ref.id === self.id && ref.spillId === spillId)) {
        text = this.o.store.getSpill(spillId)?.slice(0, MAX_SPILL_CHARS) ?? text
      }
    }
    return text
  }

  /** Earlier tasks that share a stable identifier (same link, mail thread, adapter key) with this one. */
  private relatedBlock(ticket: Ticket): string[] {
    let related: ReturnType<typeof relatedTickets>
    try { related = relatedTickets(this.o.store, ticket.id) } catch { return [] }
    if (!related.length) return []
    return ['', 'Related earlier tasks (they share a stable identifier with this one, such as the same link or mail thread). Treat them as context; do not redo their work:',
      ...related.map(item => `- ${item.id} "${item.title}" (${item.state}) via ${item.via.join(', ')}`)]
  }

  task(ticket: Ticket, retry: boolean): string {
    const lines = [
      `You are doing one task for the owner of a personal agent. Work in the current directory${retry ? ' (this is a retry of an earlier attempt in the same session; continue from what you already did)' : ''}.`,
      '',
      `Task: ${ticket.title}`,
      ...(ticket.brief && ticket.brief !== ticket.title ? [`Scope: ${ticket.brief}`] : []),
      ...(this.request(ticket) ? ['', 'The owner wrote:', this.request(ticket)] : []),
      ...this.relatedBlock(ticket),
      '',
      'Rules:',
      '- Do the work yourself with your own tools. Verify before you claim anything is done.',
      '- Your final message is delivered to the owner after a review gate. Write it in the owner\'s language as the finished result: concrete values, file paths, links and sources, no internal reasoning.',
      '- You cannot ask the owner interactively. If something blocks you, finish with what you tried and exactly what is needed.',
      '- Do not take on anything unrelated to this task.',
    ]
    if (this.market(ticket)) {
      lines.push('',
        'This is a scheduled market-close occurrence. End your final message with exactly one last line:',
        `${MARKET_PREFIX} report YYYY-MM-DD   (a verified close report; the date in the exchange's local timezone)`,
        `${MARKET_PREFIX} source-failure       (the data needed could not be obtained; say why above)`,
        `${MARKET_PREFIX} none                 (nothing to report today, e.g. an inapplicable early-close check)`)
    }
    return lines.join('\n')
  }

  /** Start (or resume, or re-attach to) this ticket's CLI session. Returns at once. */
  launch(ticket: Ticket, node?: string): void {
    const assignment = ticket.assignments.at(-1)
    if (!assignment) throw new Error(`ticket ${ticket.id} has no assignment`)
    const sessionId = workerSessionId(ticket.id)
    const { runner } = this.o
    const existing = runner.info(ticket.id)
    this.o.assignmentStarted(ticket.id, assignment.id, sessionId)
    if (node) this.o.assignmentPlaced(ticket.id, assignment.id, node)
    if (!existing) {
      const cwd = this.o.workspace(ticket.id)
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 })
      runner.start(ticket.id, cwd, this.task(ticket, false), this.o.config)
    } else if (existing.state === 'running') {
      // Already running (duplicate start, or the restart-recovery replacement assignment): just watch it.
    } else if (!this.reported(ticket.id, existing.turns)) {
      // The turn finished but nobody reported it (LofiBot was down). Restart recovery ends the
      // interrupted assignment and launches a replacement, so this is that relaunch: report the
      // finished turn, never run it a second time. Deliberately independent of assignment ids.
    } else {
      runner.continue(ticket.id, this.task(ticket, true)) // a real retry of a turn that was already reported
    }
    // Where in the ticket's execution tree this session hangs; each turn's span is created under it.
    const parent = this.o.tracing?.carrier()
    if (parent) this.o.store.putDoc('agent_cli_launch_parent', ticket.id, parent)
    this.o.store.startInboxSession({ id: sessionId, role: 'worker', ticketId: ticket.id, status: 'running', heartbeat: new Date().toISOString(), createdAt: new Date().toISOString() })
    this.o.log(`[agent-cli] worker launched ticketId=${ticket.id} kind=${this.o.config.kind} session=${runner.info(ticket.id)?.cliSessionId ?? '-'}`)
    this.attach(ticket.id)
  }

  hasSession(ticketId: string): boolean { return !!this.o.runner.info(ticketId) }

  /**
   * When each running CLI session last did something, by ticket id: the later of its last event and
   * the turn's start. Read from disk, so it is right across restarts and for a session another
   * process is driving. A session that is not running is not alive, whatever it last wrote.
   */
  livenessByTicket(): ReadonlyMap<string, number> {
    const seen = new Map<string, number>()
    for (const info of this.o.runner.list()) {
      if (info.state !== 'running') continue
      const at = Date.parse(info.lastActivityAt ?? info.updatedAt)
      if (Number.isFinite(at)) seen.set(info.key, at)
    }
    return seen
  }

  /** Owner follow-up on a ticket that has a CLI session: same conversation, next turn. */
  followUp(ticketId: string, text: string): Promise<void> {
    const { runner } = this.o
    if (!runner.info(ticketId)) return Promise.resolve()
    const go = async (): Promise<void> => {
      if (runner.info(ticketId)?.state === 'running') await runner.done(ticketId)
      const ticket = this.o.store.isOpen ? this.o.store.getDoc<Ticket>('ticket', ticketId) : undefined
      if (!ticket || ticket.ended) return
      runner.continue(ticketId, text)
      this.attach(ticketId)
    }
    return go().catch(error => this.o.log(`[agent-cli] follow-up failed ticketId=${ticketId}: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** The ticket ended or was stopped: stop its CLI too. A finished session is left alone. */
  cancel(ticketId: string): void {
    try { if (this.o.runner.info(ticketId)?.state === 'running') this.o.runner.cancel(ticketId) } catch (error) {
      this.o.log(`[agent-cli] cancel failed ticketId=${ticketId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** After a restart: watch running sessions and report turns that finished while we were down. */
  recover(): void {
    if (!this.o.store.isOpen) return
    for (const info of this.o.runner.list()) {
      const ticket = this.o.store.getDoc<Ticket>('ticket', info.key)
      if (!ticket || ticket.ended) continue
      this.attach(info.key)
    }
  }

  private attach(ticketId: string): void {
    if (this.attached.has(ticketId)) return
    this.attached.add(ticketId)
    const { runner, tracing, store } = this.o
    const watch = async (): Promise<AgentCliSessionInfo> => {
      // Inside the turn span: CLI steps recorded from here on nest under it.
      const turnSpan = tracing?.carrier()
      if (turnSpan) store.putDoc('agent_cli_trace_parent', ticketId, turnSpan)
      const info = await runner.done(ticketId)
      this.trace(ticketId, true)
      // A failed turn marks its own span ERROR so the panel's first-error logic points at it.
      if (info.state === 'failed') throw new CliTurnFailure(info)
      return info
    }
    const current = runner.info(ticketId)
    const launchParent = normalizeTraceCarrier(store.getDoc<TraceCarrier>('agent_cli_launch_parent', ticketId))
    const traced: Promise<AgentCliSessionInfo> = tracing
      ? tracing.run('agent.cli.turn', 'CHAIN',
        { 'lofibot.ticket_id': ticketId, 'lofibot.agent_cli': current?.kind ?? this.o.config.kind, 'lofibot.agent_cli_turn': current?.turns ?? 0, 'lofibot.agent_cli_session': current?.cliSessionId ?? '' },
        { cwd: current?.cwd, kind: current?.kind, turn: current?.turns, session: current?.cliSessionId ?? current?.cliSessionName }, watch, launchParent)
      : watch()
    const turn = traced
      .catch(error => { if (error instanceof CliTurnFailure) return error.info; throw error })
      .then(info => this.turnEnded(ticketId, info))
      .catch(error => this.o.log(`[agent-cli] watch failed ticketId=${ticketId}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.attached.delete(ticketId); this.turns.delete(ticketId) })
    this.turns.set(ticketId, turn)
  }

  /**
   * Resolve when every attached CLI turn has ended and been reported. For callers that mean
   * "wait for the work" (`lofibot chat`, a window that has not negotiated async replies).
   * Shutdown must not use this: a CLI session outlives the process by design.
   */
  async settled(): Promise<void> {
    for (let wave = 0; wave < 1000 && this.turns.size; wave += 1) await Promise.allSettled([...this.turns.values()])
  }

  /** New CLI output was written: mirror it into the trace once per batch, not once per line. */
  activity(ticketId: string): void {
    if (this.scheduled.has(ticketId)) return
    this.scheduled.add(ticketId)
    const timer = setTimeout(() => { this.scheduled.delete(ticketId); try { this.trace(ticketId) } catch { /* tracing never changes execution */ } }, 60)
    timer.unref()
  }

  /**
   * Mirror new CLI events into the trace as spans under the current turn span. Idempotent
   * (a persisted cursor) and restart-safe (an unanswered tool call is persisted, not held in memory).
   */
  trace(ticketId: string, final = false): void {
    const { tracing, store, runner } = this.o
    if (!tracing || !store.isOpen) return
    const cursor = store.getDoc<{ seq: number }>('agent_cli_trace_cursor', ticketId)?.seq ?? 0
    const events = runner.events(ticketId, cursor)
    if (!events.length && !final) return
    const parent = normalizeTraceCarrier(store.getDoc<TraceCarrier>('agent_cli_trace_parent', ticketId))
    const cli = runner.info(ticketId)?.kind ?? this.o.config.kind
    let pending = store.getDoc<AgentCliEvent>('agent_cli_trace_pending', ticketId)
    const emit = (name: string, kind: 'CHAIN' | 'TOOL', attrs: Record<string, string | number | boolean>, input: unknown, output: unknown, error?: string): void => {
      try {
        tracing.runSync(name, kind, { 'lofibot.ticket_id': ticketId, 'lofibot.agent_cli': cli, ...attrs }, input, () => { if (error) throw new Error(error); return output }, parent)
      } catch { /* the span records the failure; tracing never changes execution */ }
    }
    const meta = (event: AgentCliEvent): Record<string, string | number | boolean> => ({ 'lofibot.agent_cli_seq': event.seq, 'lofibot.agent_cli_turn': event.turn })
    // Token counts ride on the one span of the event that reported them, so a sum over spans is exact.
    const tokens = (event: AgentCliEvent): Record<string, number> => ({
      ...(event.usage?.input !== undefined ? { 'llm.token_count.prompt': event.usage.input } : {}),
      ...(event.usage?.output !== undefined ? { 'llm.token_count.completion': event.usage.output } : {}),
    })
    const call = (open: AgentCliEvent, result?: AgentCliEvent): void => emit('tool.invoke', 'TOOL',
      { 'tool.name': open.tool ?? result?.tool ?? 'tool', ...meta(result ?? open), ...(result ? {} : { 'lofibot.agent_cli_unanswered': true }) },
      open.input ?? result?.input, result ? result.output : '（Agent 没有返回这次调用的结果）',
      result?.isError ? String(typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? 'tool error')).slice(0, 2000) : undefined)
    for (const event of events) {
      if (event.type === 'tool_call') {
        if (pending) call(pending)
        pending = event
      } else if (event.type === 'tool_result') {
        const open = pending ?? { ...event, type: 'tool_call' as const, output: undefined }
        pending = undefined
        call(open, event)
      } else if (event.type === 'text') emit('agent.cli.message', 'CHAIN', { ...meta(event), ...tokens(event) }, undefined, event.text, event.isError ? event.text || 'Agent 消息报告了错误' : undefined)
      else if (event.type === 'session') emit('agent.cli.session', 'CHAIN', { ...meta(event), 'lofibot.agent_cli_session': event.sessionId ?? '' }, undefined, event.sessionId)
      else if (event.type === 'result') emit('agent.cli.result', 'CHAIN', { ...meta(event), ...tokens(event) }, undefined, event.text, event.isError ? event.text || 'Agent 报告本轮失败' : undefined)
      else if (event.type === 'error') emit('agent.cli.error', 'CHAIN', meta(event), undefined, event.text)
      else if (event.usage && Object.keys(tokens(event)).length) emit('agent.cli.usage', 'CHAIN', { ...meta(event), ...tokens(event) }, undefined, undefined)
    }
    if (final && pending) { call(pending); pending = undefined }
    if (pending) store.putDoc('agent_cli_trace_pending', ticketId, pending); else store.deleteDoc('agent_cli_trace_pending', ticketId)
    if (events.length) store.putDoc('agent_cli_trace_cursor', ticketId, { seq: events.at(-1)!.seq })
  }

  private async turnEnded(ticketId: string, info: AgentCliSessionInfo): Promise<void> {
    const { store, tools, tracing } = this.o
    if (!store.isOpen) return
    this.trace(ticketId, true)
    if (this.reported(ticketId, info.turns)) return
    const ticket = store.getDoc<Ticket>('ticket', ticketId)
    const assignment = ticket?.assignments.at(-1)
    const sessionId = workerSessionId(ticketId)
    try {
      if (!ticket || ticket.ended || !assignment || assignment.state === 'ended') return
      let text: string
      let kind: 'ready' | 'failed'
      let deliver = true
      let marketOutcome: 'report' | 'source-failure' | undefined
      let marketDate: string | undefined
      if (info.state === 'completed') {
        const raw = (info.result ?? '').trim()
        const parsed = this.market(ticket) ? parseMarketMarker(raw) : { body: raw }
        text = parsed.body
        kind = 'ready'
        if (this.market(ticket)) {
          if (parsed.outcome === 'report' && parsed.date) { marketOutcome = 'report'; marketDate = parsed.date }
          else if (parsed.outcome === 'none') deliver = false
          else {
            marketOutcome = 'source-failure'
            kind = 'failed'
            text = `任务未完成：Agent 没有给出收盘结果标记，无法确认这是一份已核实的收盘报告。\n${text}`.slice(0, MAX_REPORT_CHARS)
          }
        }
        if (!text) { kind = 'failed'; text = '任务未完成：Agent 结束了，但没有给出任何结果。'; if (this.market(ticket)) marketOutcome = 'source-failure' }
      } else if (info.state === 'cancelled') {
        // The owner or Router stopped it; the stop path already ended the ticket if it was meant to.
        text = '任务已被取消。'; kind = 'failed'; deliver = false
      } else {
        text = `任务执行失败：${this.o.redact(info.error ?? 'Agent 异常结束').slice(0, 1200)}\n会话已保留：lofibot agent open ${ticketId} 可手动接管，lofibot agent continue ${ticketId} "…" 可接着做。`
        kind = 'failed'
        if (this.market(ticket)) marketOutcome = 'source-failure'
      }
      const call = {
        id: `cli-report-${ticketId}-${info.turns}`, name: 'report_to_router',
        args: { text: this.o.redact(text).slice(0, MAX_REPORT_CHARS), kind, deliver, ...(marketOutcome ? { marketOutcome } : {}), ...(marketDate ? { marketDate } : {}) },
      }
      const invoke = () => withSessionRole('worker', () => tools.invoke(call, { sessionId, role: 'worker', ticketId, assignmentId: assignment.id }))
      if (tracing) await tracing.run('tool.invoke', 'TOOL', { 'tool.name': call.name, 'lofibot.agent_cli_report': true, 'lofibot.ticket_id': ticketId }, call.args, invoke, normalizeTraceCarrier(store.getDoc('agent_cli_launch_parent', ticketId)))
      else await invoke()
      store.putDoc('agent_cli_reported', `${ticketId}:${info.turns}`, { at: new Date().toISOString(), state: info.state })
    } catch (error) {
      // Not marked reported: the next launch or recovery retries, and the gate's own
      // idempotency (call id) prevents a duplicate delivery.
      this.o.log(`[agent-cli] report failed ticketId=${ticketId}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (store.isOpen) store.upsertSession({ id: sessionId, role: 'worker', ticketId, status: 'idle', heartbeat: new Date().toISOString(), createdAt: new Date().toISOString() })
    }
  }

  detach(): void { this.o.runner.detach() }
}
