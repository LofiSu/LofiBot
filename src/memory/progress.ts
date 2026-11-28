import type { Store } from '../store/sqlite.ts'

export const STATE_KIND = 'memory_dream_progress'
export const SCOPE_KIND = 'memory_dream_scope'

export interface DreamProgress {
  through: number
  retryAt?: number
  perSession?: true
}

export interface DreamCheckpoint {
  sessionThrough: number
  scopeThrough: number
  nextSessionThrough: number
  nextScopeThrough: number
}

export function checkpointIsCurrent(store: Store, scope: string, id: string, checkpoint: DreamCheckpoint): boolean {
  return (store.getDoc<DreamProgress>(STATE_KIND, id)?.through ?? 0) === checkpoint.sessionThrough
    && (store.getDoc<number>(SCOPE_KIND, scope) ?? 0) === checkpoint.scopeThrough
}

export function advanceDreamCheckpoint(store: Store, scope: string, id: string, checkpoint: DreamCheckpoint): void {
  store.putDoc(STATE_KIND, id, { through: checkpoint.nextSessionThrough, perSession: true })
  store.putDoc(SCOPE_KIND, scope, checkpoint.nextScopeThrough)
}
