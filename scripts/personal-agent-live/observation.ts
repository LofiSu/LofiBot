export interface ObservedTimer { id: string; scope_id: string; due_at: number; kind: string; state: string }
export function futureFollowUp(rows: unknown[], now: number, requestedAt: number): ObservedTimer | undefined {
  return rows.find((row): row is ObservedTimer => {
    if (!row || typeof row !== 'object') return false
    const value = row as Record<string, unknown>
    return value.kind === 'follow-up' && value.state === 'pending' && typeof value.id === 'string'
      && typeof value.scope_id === 'string' && typeof value.due_at === 'number'
      && Number.isSafeInteger(value.due_at) && value.due_at > now && value.due_at >= requestedAt - 1000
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
