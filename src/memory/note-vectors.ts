import { createHash } from 'node:crypto'
import { cosine, type EmbeddingPort } from './embedding.ts'
import type { Store } from '../store/sqlite.ts'

export const NOTE_VECTOR_KIND = 'memory_note_vectors'
interface Source { path: string; text: string }
interface VectorEntry { path: string; digest: string; vector: number[] }
interface VectorCache { version: 1; providerId: string; dimensions: number; entries: VectorEntry[] }

function validVector(value: unknown, dimensions?: number): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 4096
    && (dimensions === undefined || value.length === dimensions)
    && value.every(n => typeof n === 'number' && Number.isFinite(n))
}
function sourceDigest(note: Source): string {
  return createHash('sha256').update(JSON.stringify(['prefix-24k-v1', note.path, note.text])).digest('hex')
}

/** Bound model input independently of the larger persisted note limit. */
function embeddingText(note: Source): string {
  return (note.path + '\n' + note.text).slice(0, 24_000)
}

/** Derived vectors only. Source text, evidence and permissions remain in Notes. */
export class NoteVectorIndex {
  constructor(private readonly store: Store, private readonly provider?: EmbeddingPort) {}

  invalidate(scopeId: string): void { this.store.deleteDoc(NOTE_VECTOR_KIND, scopeId) }

  async prepare(scopeId: string, sources: readonly Source[], query: string): Promise<void> {
    if (!this.provider?.prepare) return
    const prior = this.store.getDoc<VectorCache>(NOTE_VECTOR_KIND, scopeId)
    const usable = prior?.version === 1 && prior.providerId === this.provider.id
      && validVector(prior.entries?.[0]?.vector, prior.dimensions) && Array.isArray(prior.entries)
    const changed = sources.filter(note => !usable || !prior.entries.some(entry => entry.path === note.path
      && entry.digest === sourceDigest(note) && validVector(entry.vector, prior.dimensions)))
    try { await this.provider.prepare([...changed.map(embeddingText), query]) } catch { /* Lexical retrieval remains available. */ }
  }

  similarities(scopeId: string, sources: readonly Source[], query: string): Map<string, number> {
    if (!this.provider || !sources.length) return new Map()
    try {
      const queryVector = [...this.provider.embed(query)]
      if (!validVector(queryVector) || !queryVector.some(n => n !== 0)) return new Map()
      const dimensions = queryVector.length
      const prior = this.store.getDoc<VectorCache>(NOTE_VECTOR_KIND, scopeId)
      const usable = prior?.version === 1 && prior.providerId === this.provider.id
        && prior.dimensions === dimensions && Array.isArray(prior.entries)
      const entries: VectorEntry[] = []
      const scores = new Map<string, number>()
      for (const note of sources) {
        const digest = sourceDigest(note)
        const cached = usable ? prior.entries.find(e => e?.path === note.path && e.digest === digest && validVector(e.vector, dimensions)) : undefined
        const vector = cached?.vector ?? [...this.provider.embed(embeddingText(note))]
        if (!validVector(vector, dimensions)) return new Map()
        entries.push({ path: note.path, digest, vector })
        scores.set(note.path, cosine(queryVector, vector))
      }
      const next: VectorCache = { version: 1, providerId: this.provider.id, dimensions, entries }
      // Read-only inspectors and cache write failures must not hide valid notes.
      if (JSON.stringify(prior) !== JSON.stringify(next)) {
        try { this.store.putDoc(NOTE_VECTOR_KIND, scopeId, next) } catch { /* Derived cache is optional. */ }
      }
      return scores
    } catch {
      // Never use stale cached scores when the current provider/query fails.
      return new Map()
    }
  }
}
