export interface ObservedTimer { id: string; scope_id: string; due_at: number; kind: string; state: string }
export function futureFollowUp(rows: unknown[], now: number, requestedAt: number): ObservedTimer | undefined {
  return rows.find((row): row is ObservedTimer => {
    if (!row || typeof row !== 'object') return false
    const value = row as Record<string, unknown>
    return value.kind === 'follow-up' && value.state === 'pending' && typeof value.id === 'string'
      && typeof value.scope_id === 'string' && typeof value.due_at === 'number'
      && Number.isSafeInteger(value.due_at) && value.due_at > now && Math.abs(value.due_at - requestedAt) <= 1000
  })
}
export function completedFollowUp(snapshot: Record<string, unknown[]>, timer: ObservedTimer): boolean {
  const identity = JSON.stringify([timer.scope_id, timer.id, timer.due_at])
  const event = (snapshot.inbox_events ?? []).find(row => {
    const value = row as Record<string, unknown>
    return value.source === 'follow-up' && value.source_event_id === identity && value.failed_at === null
  }) as Record<string, unknown> | undefined
  return !!event && (snapshot.inbox_runs ?? []).some(row => {
    const run = row as Record<string, unknown>
    return run.id === event.run_id && typeof run.finished_at === 'number'
  })
}

/** A restart may recover a timer, or its already-committed unclaimed inbox event. */
export function followUpRestartBoundary(snapshot: Record<string, unknown[]>, timer: ObservedTimer): 'pending-timer' | 'queued-event' | undefined {
  const row = (snapshot.timers ?? []).find(row => {
    const value = row as Record<string, unknown>
    return value.kind === 'follow-up' && value.scope_id === timer.scope_id && value.id === timer.id && value.due_at === timer.due_at
  }) as Record<string, unknown> | undefined
  if (row?.state === 'pending') return 'pending-timer'
  if (row?.state !== 'fired') return undefined
  const identity = JSON.stringify([timer.scope_id, timer.id, timer.due_at])
  return (snapshot.inbox_events ?? []).some(row => {
    const value = row as Record<string, unknown>
    return value.source === 'follow-up' && value.source_event_id === identity && value.run_id === null && value.failed_at === null
  }) ? 'queued-event' : undefined
}

export interface ObservedRoutine { id: string; revision: number; dueAt: number }
function documents(snapshot: Record<string, unknown[]>, kind: string): Record<string, unknown>[] {
  return (snapshot.documents ?? []).flatMap(row => {
    const doc = row as Record<string, unknown>
    if (doc.kind !== kind || typeof doc.payload !== 'string') return []
    const payload: unknown = JSON.parse(doc.payload)
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? [payload as Record<string, unknown>] : []
  })
}
export function futureRoutine(snapshot: Record<string, unknown[]>, now: number, requestedAt: number): ObservedRoutine | undefined {
  const record = documents(snapshot, 'managed_routine').find(record => record.id === 'daily-brief' && record.state === 'active')
  if (!record || typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision)) return
  const timer = (snapshot.timers ?? []).find(row => {
    const timer = row as Record<string, unknown>
    return timer.id === record.id && timer.kind === 'routine' && timer.state === 'pending' && timer.due_at === requestedAt && requestedAt > now
  })
  return timer ? { id: 'daily-brief', revision: record.revision, dueAt: requestedAt } : undefined
}
export function completedRoutine(snapshot: Record<string, unknown[]>, routine: ObservedRoutine): boolean {
  const current = documents(snapshot, 'managed_routine').find(record => record.id === routine.id)
  if (current?.state !== 'canceled') return false
  const occurrence = documents(snapshot, 'managed_routine_occurrence').find(record => {
    const trigger = record.trigger as Record<string, unknown> | undefined
    return record.routineId === routine.id && record.revision === routine.revision && trigger?.at === new Date(routine.dueAt).toISOString()
  })
  const trigger = occurrence?.trigger as Record<string, unknown> | undefined
  if (!trigger) return false
  const events = (snapshot.inbox_events ?? []).filter(row => {
    const event = row as Record<string, unknown>
    return event.source === 'scheduler' && event.source_event_id === trigger.id && event.failed_at === null
  }) as Record<string, unknown>[]
  return events.length === 1 && (snapshot.inbox_runs ?? []).some(row => {
    const run = row as Record<string, unknown>
    return run.id === events[0]!.run_id && typeof run.finished_at === 'number'
  })
}

export function completedSubmission(snapshot: Record<string, unknown[]>, id: string): boolean {
  const event = (snapshot.inbox_events ?? []).find(row => {
    const event = row as Record<string, unknown>
    return event.source_event_id === id && event.source === 'im' && event.failed_at === null
  }) as Record<string, unknown> | undefined
  return !!event && (snapshot.inbox_runs ?? []).some(row => {
    const run = row as Record<string, unknown>
    return run.id === event.run_id && typeof run.finished_at === 'number'
  })
}
