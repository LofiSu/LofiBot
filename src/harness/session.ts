import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { sanitizeApprovalText } from '../core/collab.ts'
import type { ToolCall } from './model.ts'
import type { Store } from '../store/sqlite.ts'
import type { DeferredClarificationCall, Ticket } from '../shared/types.ts'

export interface JournalEntry {
  /** Stable session-local cursor. Numeric SQLite evidence IDs remain unchanged. */
  id?: string
  parentId?: string | null
  timestamp?: string
  sessionId?: string
  t?: string
  contextContent?: string
  toolSpillId?: string
  compaction?: unknown
  role?: string
  kind?: string
  content?: string
  name?: string
  toolCallId?: string
  toolCalls?: ToolCall[]
}

export function workerSessionId(ticketId: string): string {
  return `worker_${ticketId}`
}

/** Router shards get their own session; the default shard keeps the legacy id. */
export function routerSessionId(shard?: string): string {
  return !shard || shard === 'default' || shard === 'router' ? 'router' : `router:${shard}`
}

/**
 * A direct iMessage thread gets its own Router shard. Without this every
 * conversation shares one Router session (and its history), so two people
 * chatting at once can bleed into each other's replies.
 */
export function directChatRouterShard(ticket: Ticket): string | undefined {
  const thread = directChatThread(ticket)
  return thread ? `thread:${thread}` : undefined
}

/** The direct 1:1 thread a ticket belongs to (iMessage handle or Feishu P2P IM). */
export function directChatThread(ticket: Ticket): string | undefined {
  for (const channel of ticket.channels) {
    if (!channel.thread) continue
    if (channel.source === 'imessage'
      && Boolean(channel.address?.handle)
      && !channel.address?.group) {
      return channel.thread
    }
    if (channel.source === 'im') {
      if (channel.address?.group) continue
      const provider = channel.address?.provider
      if (provider === 'feishu' || channel.address?.chat_id) return channel.thread
    }
  }
  return undefined
}

/** True when both tickets belong to the same direct chat thread. */
export function sharesDirectChatThread(ticket: Ticket, thread: string): boolean {
  return ticket.channels.some(channel =>
    (channel.source === 'imessage' || channel.source === 'im')
    && channel.thread === thread
    && directChatThread(ticket) === thread)
}

/**
 * The shard that owns Router tools for a ticket. A direct chat always uses its
 * thread shard, matching the session the Harness actually ran; otherwise the
 * disposition shard applies.
 */
export function routerOwnerShard(ticket: Ticket, dispositionShard?: string): string {
  return directChatRouterShard(ticket) ?? dispositionShard ?? 'default'
}

export interface DeferredToolResolution {
  approvalId: string
  outcome: string
  answer?: string
}

/** Append-only JSONL plus a SQLite copy so a restart can still read the session. */
export class SessionJournal {
  private announced = false
  private readonly tails = new Map<string, string | null>()

  constructor(
    private readonly dir: string,
    private readonly store: Store,
    private readonly log: (line: string) => void,
  ) {
    fs.mkdirSync(dir, { recursive: true })
  }

  append(sessionId: string, event: Record<string, unknown>): JournalEntry {
    if (!this.announced) {
      this.announced = true
      this.log(`[harness] session journal jsonl dir=${this.dir}`)
    }
    const write = (): JournalEntry => {
      // Cached history may belong to another writer's earlier snapshot.
      let parentId: string | null = null
      if (this.store.isOpen) {
        const tail = this.store.lastMessage(sessionId)
        if (tail) {
          try {
            const parsed = JSON.parse(tail.body) as JournalEntry
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              && (parsed.sessionId === undefined || parsed.sessionId === sessionId)
              && typeof parsed.id === 'string' && parsed.id
              && (parsed.parentId === undefined || parsed.parentId === null || typeof parsed.parentId === 'string')) parentId = parsed.id
            else { this.history(sessionId); parentId = this.tails.get(sessionId) ?? null }
          } catch { this.history(sessionId); parentId = this.tails.get(sessionId) ?? null }
        }
      } else {
        this.history(sessionId)
        parentId = this.tails.get(sessionId) ?? null
      }
      const timestamp = new Date().toISOString()
      const entry: JournalEntry = { ...event, id: randomUUID(), parentId, timestamp, t: timestamp, sessionId }
      const line = JSON.stringify(entry)
      if (!this.store.isOpen) {
        fs.appendFileSync(path.join(this.dir, `${sessionId}.jsonl`), `${line}\n`)
        this.tails.set(sessionId, entry.id!)
        return entry
      }
      this.store.appendMessage(sessionId, String(event.role ?? event.kind ?? 'event'), line)
      this.store.updateSessionHeartbeat(sessionId, timestamp)
      this.store.afterCommit(() => {
        this.tails.set(sessionId, entry.id!)
        try { fs.appendFileSync(path.join(this.dir, `${sessionId}.jsonl`), `${line}\n`) }
        catch { this.log('[harness] journal mirror write failed; SQLite entry retained') }
      })
      return entry
    }
    return this.store.isOpen ? this.store.atomic(write, 'immediate') : write()
  }

  /** Compare-and-append under the existing SQLite writer transaction. */
  appendCompaction(sessionId: string, expected: readonly JournalEntry[], event: Record<string, unknown>): JournalEntry {
    if (!this.store.isOpen) throw new Error('Compaction requires an open journal store')
    return this.store.atomic(() => {
      if (JSON.stringify(this.history(sessionId)) !== JSON.stringify(expected)) throw new Error('Session changed during compaction')
      const timestamp = new Date().toISOString()
      const entry: JournalEntry = { ...event, kind: 'compaction', id: randomUUID(),
        parentId: this.tails.get(sessionId) ?? null, timestamp, t: timestamp, sessionId }
      const line = JSON.stringify(entry)
      this.store.appendMessage(sessionId, 'compaction', line)
      this.store.updateSessionHeartbeat(sessionId, timestamp)
      // Never publish a rolled-back SQLite checkpoint into the JSONL fallback.
      this.store.afterCommit(() => {
        this.tails.set(sessionId, entry.id!)
        try { fs.appendFileSync(path.join(this.dir, `${sessionId}.jsonl`), `${line}\n`) }
        catch { this.log('[harness] journal compaction mirror write failed; SQLite checkpoint retained') }
      })
      return entry
    }, 'immediate')
  }

  /** Prior turns for this session. The next model call is built from these entries. */
  history(sessionId: string, options: { raw?: boolean } = {}): JournalEntry[] {
    const lines = this.lines(sessionId)
    const entries: JournalEntry[] = []
    const resolved = !options.raw && this.store.isOpen
      ? this.store.getDoc<Record<string, DeferredToolResolution>>('deferred_tool_session', sessionId)
      : undefined
    const ids = new Set<string>()
    for (let ordinal = 0; ordinal < lines.length; ordinal++) {
      const line = lines[ordinal]!
      try {
        const parsed = JSON.parse(line) as JournalEntry
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || (parsed.sessionId !== undefined && parsed.sessionId !== sessionId)
          || (parsed.id !== undefined && (typeof parsed.id !== 'string' || !parsed.id))
          || (parsed.parentId !== undefined && parsed.parentId !== null && typeof parsed.parentId !== 'string')) {
          throw new Error('invalid entry')
        }
        // Original physical ordinal and bytes make duplicate legacy rows distinct,
        // yet produce the same cursor from the SQLite copy and JSONL fallback.
        const id = parsed.id ?? `legacy:${createHash('sha256')
          .update(JSON.stringify([sessionId, ordinal, line])).digest('hex')}`
        if (ids.has(id)) throw new Error('duplicate entry')
        ids.add(id)
        parsed.id = id
        parsed.sessionId = sessionId
        if (parsed.parentId === undefined) parsed.parentId = entries.at(-1)?.id ?? null
        parsed.timestamp ??= parsed.t
        const result = parsed.toolCallId && resolved && Object.hasOwn(resolved, parsed.toolCallId)
          ? resolved[parsed.toolCallId]
          : undefined
        if (result && parsed.role === 'tool' && parsed.name === 'request_approval') {
          try {
            const prior = JSON.parse(String(parsed.content)) as { approvalId?: string }
            if (prior?.approvalId === result.approvalId) {
              parsed.content = JSON.stringify({
                ...prior,
                deferredOutcome: result.outcome,
                ...(result.answer !== undefined ? { answer: result.answer } : {}),
              })
            }
          } catch {
            // Preserve raw legacy tool results.
          }
        }
        entries.push(parsed)
      } catch {
        // Never log the raw line: it may contain private evidence.
        this.log(`[harness] invalid journal entry ordinal=${ordinal}`)
      }
    }
    this.tails.set(sessionId, entries.at(-1)?.id ?? null)
    if (options.raw) return entries
    if (resolved) this.restoreMissingClarifications(sessionId, entries, resolved)
    return this.projectInterruptedBatches(sessionId, entries)
  }

  private projectInterruptedBatches(sessionId: string, entries: JournalEntry[]): JournalEntry[] {
    const projected: JournalEntry[] = []
    for (let i = 0; i < entries.length; i++) {
      const assistant = entries[i]!
      projected.push(assistant)
      const calls = assistant.toolCalls
      if (assistant.role !== 'assistant' || !Array.isArray(calls) || !calls.length) continue
      if (calls.some(call => !call || typeof call.id !== 'string' || !call.id
        || typeof call.name !== 'string' || !call.name)) continue
      const ids = new Set(calls.map(call => call.id))
      // Ambiguous provider identities cannot be safely reconciled. Leave invalid
      // protocol visible so the context validator rejects it.
      if (ids.size !== calls.length) continue
      let end = i + 1
      while (end < entries.length && entries[end]!.role !== 'assistant' && entries[end]!.role !== 'user') end++
      const batch = entries.slice(i + 1, end)
      const results = batch.filter(entry => entry.role === 'tool')
      if (results.some(result => !calls.some(call => call.id === result.toolCallId && call.name === result.name))
        || new Set(results.map(result => result.toolCallId)).size !== results.length) continue
      for (const call of calls) {
        const actual = results.find(result => result.toolCallId === call.id)
        projected.push(actual ?? {
          id: `interrupted:${createHash('sha256').update(JSON.stringify([sessionId, assistant.id, call.id])).digest('hex')}`,
          parentId: assistant.id ?? null, sessionId, timestamp: assistant.timestamp,
          role: 'tool', kind: 'context.interrupted', name: call.name, toolCallId: call.id,
          content: JSON.stringify({ error: true, interrupted: true, outcomeUnknown: true, requiresReconciliation: true,
            message: 'Execution was interrupted before a durable result was recorded. The operation may or may not have occurred. Reconcile its actual state before retrying or claiming success.' }),
        })
      }
      projected.push(...batch.filter(entry => entry.role !== 'tool'))
      i = end - 1
    }
    return projected
  }

  private restoreMissingClarifications(
    sessionId: string,
    entries: JournalEntry[],
    resolved: Record<string, DeferredToolResolution>,
  ): void {
    if (!sessionId.startsWith('worker_')) return
    const ticket = this.store.getDoc<Ticket>('ticket', sessionId.slice('worker_'.length))
    if (!ticket?.collab?.approvals?.length || workerSessionId(ticket.id) !== sessionId) return

    // Provider call IDs must identify exactly one original call in this journal.
    const occurrences = new Map<string, number>()
    for (const entry of entries) {
      if (entry.role !== 'assistant' || !Array.isArray(entry.toolCalls)) continue
      for (const call of entry.toolCalls) {
        if (typeof call?.id === 'string') occurrences.set(call.id, (occurrences.get(call.id) ?? 0) + 1)
      }
    }

    for (let i = entries.length - 1; i >= 0; i--) {
      const assistant = entries[i]!
      const calls = assistant.toolCalls
      if (assistant.role !== 'assistant' || !Array.isArray(calls) || !calls.length) continue
      let end = i + 1
      while (end < entries.length && entries[end]!.role !== 'assistant' && entries[end]!.role !== 'user') end++
      const batch = entries.slice(i + 1, end)
      const results = new Map<string, JournalEntry>()
      for (const entry of batch) {
        if (entry.role === 'tool' && entry.toolCallId && !results.has(entry.toolCallId)) {
          results.set(entry.toolCallId, entry)
        }
      }
      let restored = false
      for (const call of calls) {
        if (call?.name !== 'request_approval' || occurrences.get(call.id) !== 1 || results.has(call.id)
          || call.args?.clarification !== true || call.args.publish != null || call.args.resume_publish === true
          || typeof call.args.action !== 'string' || !Object.hasOwn(resolved, call.id)) continue
        const resolution = resolved[call.id]
        if (!resolution) continue
        const approval = ticket.collab.approvals.find(item => item.id === resolution.approvalId)
        const binding = approval?.deferredClarification
        if (!approval || approval.publish || approval.deferredPublish || binding?.toolName !== call.name
          || binding.sessionId !== sessionId || binding.requestCallId !== call.id
          || approval.action !== sanitizeApprovalText(call.args.action)) continue
        const receipt = this.store.getDoc<DeferredToolResolution & DeferredClarificationCall>(
          'deferred_tool_result', JSON.stringify([ticket.id, approval.id]),
        )
        if (!receipt || receipt.toolName !== call.name || receipt.sessionId !== sessionId
          || receipt.requestCallId !== call.id || receipt.approvalId !== approval.id
          || receipt.outcome !== resolution.outcome || receipt.answer !== resolution.answer) continue
        results.set(call.id, {
          id: `recovered:${createHash('sha256').update(JSON.stringify([sessionId, assistant.id, call.id])).digest('hex')}`,
          parentId: assistant.id ?? null, sessionId, timestamp: assistant.timestamp,
          role: 'tool', kind: 'context.recovered', name: call.name, toolCallId: call.id,
          content: JSON.stringify({
            approvalId: approval.id,
            actionId: approval.actionId,
            status: 'pending',
            deferredOutcome: receipt.outcome,
            ...(receipt.answer !== undefined ? { answer: receipt.answer } : {}),
          }),
        })
        restored = true
      }
      if (!restored) continue

      // Add only proven clarification receipts. Preserve every original call
      // and result so the general recovery projection can detect ambiguity.
      entries.splice(end, 0, ...calls.filter(call => call
        && !batch.some(entry => entry.role === 'tool' && entry.toolCallId === call.id)
        && results.get(call.id)?.name === call.name).map(call => results.get(call.id)!))
    }
  }

  /** A delayed post-commit mirror may arrive after its child. Only a complete,
   * unique UUID suffix rooted at the unchanged legacy prefix proves an order.
   * Partial or corrupt files retain their physical order; bytes are never rewritten. */
  private orderMirroredChain(sessionId: string, lines: string[]): string[] {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const children = new Map<string | null, { id: string; line: string }>()
    const ids = new Set<string>()
    let prefixLength = 0
    let root: string | null = null
    try {
      for (let ordinal = 0; ordinal < lines.length; ordinal++) {
        const line = lines[ordinal]!
        const entry = JSON.parse(line) as JournalEntry
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)
          || (entry.sessionId !== undefined && entry.sessionId !== sessionId)) return lines
        if (entry.id === undefined) {
          // Legacy cursors depend on physical ordinals and original bytes. They
          // can anchor a suffix only while they remain an untouched prefix.
          if (children.size || (entry.parentId !== undefined && entry.parentId !== root)) return lines
          root = `legacy:${createHash('sha256').update(JSON.stringify([sessionId, ordinal, line])).digest('hex')}`
          prefixLength++
          continue
        }
        if (entry.sessionId !== sessionId || typeof entry.id !== 'string' || !uuid.test(entry.id)
          || (entry.parentId !== root && (typeof entry.parentId !== 'string' || !uuid.test(entry.parentId)))
          || ids.has(entry.id) || children.has(entry.parentId ?? null) || entry.parentId === undefined) return lines
        ids.add(entry.id)
        children.set(entry.parentId, { id: entry.id, line })
      }
      const ordered: string[] = lines.slice(0, prefixLength)
      const visited = new Set<string>()
      let child = children.get(root)
      while (child && !visited.has(child.id)) {
        visited.add(child.id)
        ordered.push(child.line)
        child = children.get(child.id)
      }
      return ordered.length === lines.length ? ordered : lines
    } catch {
      return lines
    }
  }

  private lines(sessionId: string): string[] {
    if (this.store.isOpen) return this.store.listMessages(sessionId).map(row => row.body)
    const file = path.join(this.dir, `${sessionId}.jsonl`)
    if (!fs.existsSync(file)) return []
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0)
    return this.orderMirroredChain(sessionId, lines)
  }
}
