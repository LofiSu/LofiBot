import { createHash } from 'node:crypto'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'
import { canonicalTokens, queryTokens } from './text.ts'

export interface ContextRef {
  itemId: string
  revision: number
}

export interface ContextScope {
  ownerId: string
  principalId: string
  ticketId?: string
  attemptId?: string
  grantId?: string
}

export interface ContextDraft {
  sourceId: string
  sourceBinding?: string
  externalKey: string
  sourceVersion: string
  observedAt: string
  kind: string
  originUri?: string
  projectRefs?: readonly string[]
  text: string
  gmailProof?: { version: 'exact-metadata-v1'; projectionDigest: string }
}

interface ContextItem {
  id: string
  ownerId: string
  sourceId: string
  sourceBinding?: string
  currentRevision: number
}

interface ContextRevision extends ContextRef, Omit<ContextDraft, 'text' | 'sourceBinding'> {
  blobId: string
}

export interface AgentContextGrantBinding {
  version: 1
  peerId: string
  generation: number
  endpoint: string
  credentialBinding: string
  cachedExport?: 'owner-approved-v1'
  liveGmailExport?: 'owner-approved-v1'
}

interface ContextGrant {
  ownerId: string
  principalId: string
  ticketId: string
  attemptId: string
  expiresAt: string
  allowedRefs: readonly ContextRef[]
  agent?: AgentContextGrantBinding
}

export type ContextExcerpt = Omit<ContextRevision, 'blobId' | 'gmailProof'> & {
  text: string
  isCurrent: boolean
}

const ITEM = 'personal_context_item'
const REVISION = 'personal_context_revision'
const SEQUENCE = 'personal_context_sequence'
const VERSION = 'personal_context_version'
const REVOKED = 'personal_context_revoked_source'
const GRANT = 'personal_context_grant'

function key(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function unavailable(): UserError {
  return new UserError('context reference is unavailable')
}

/** Owner-scoped context. Its callers must supply identities from trusted runtime state. */
export class PersonalContext {
  constructor(
    private readonly store: Store,
    private readonly redact: (text: string) => string,
    private readonly isSourceAuthorized: (ownerId: string, sourceId: string, sourceBinding?: string) => boolean,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  index(ownerId: string, draft: ContextDraft): ContextRef | undefined {
    if (![ownerId, draft.sourceId, draft.externalKey, draft.sourceVersion, draft.kind].every(value => value.trim())
      || !Number.isFinite(Date.parse(draft.observedAt))) {
      throw new UserError('invalid personal context source metadata')
    }
    if (!this.isSourceAuthorized(ownerId, draft.sourceId, draft.sourceBinding)) return undefined
    const itemId = draft.sourceBinding === undefined
      ? key(ownerId, draft.sourceId, draft.externalKey)
      : key(ownerId, draft.sourceId, draft.externalKey, draft.sourceBinding)
    const sourceKey = key(ownerId, draft.sourceId)
    const versionKey = key(itemId, draft.sourceVersion)
    return this.store.atomic(() => {
      if (this.store.getDoc(REVOKED, sourceKey)) return undefined
      const replay = this.store.getDoc<ContextRef>(VERSION, versionKey)
      if (replay) return replay
      const item = this.store.getDoc<ContextItem>(ITEM, itemId)
      const current = item && this.revision({ itemId, revision: item.currentRevision })
      // Late observations may be read by reference and do not displace newer evidence.
      const revision = this.store.getDoc<{ latest: number }>(SEQUENCE, itemId)?.latest ?? 0
      const ref = { itemId, revision: revision + 1 }
      const blobId = this.store.putSpill(this.redact(draft.text))
      const { text: _text, sourceBinding, ...metadata } = draft
      const record: ContextRevision = {
        ...metadata,
        ...ref,
        blobId,
        ...(draft.originUri === undefined ? {} : { originUri: this.redact(draft.originUri) }),
      }
      this.store.putDoc(REVISION, this.revisionKey(ref), record)
      this.store.putDoc(VERSION, versionKey, ref)
      this.store.putDoc(SEQUENCE, itemId, { latest: ref.revision })
      if (!current || Date.parse(draft.observedAt) >= Date.parse(current.observedAt)) {
        this.store.putDoc(ITEM, itemId, {
          id: itemId,
          ownerId,
          sourceId: draft.sourceId,
          ...(sourceBinding === undefined ? {} : { sourceBinding }),
          currentRevision: ref.revision,
        })
      }
      return ref
    })
  }

  revokeSource(ownerId: string, sourceId: string): void {
    this.store.atomic(() => {
      this.store.putDoc(REVOKED, key(ownerId, sourceId), { revokedAt: this.now() })
      for (const item of this.store.listDocs<ContextItem>(ITEM)) {
        if (item.ownerId === ownerId && item.sourceId === sourceId) {
          this.store.deleteDoc(ITEM, item.id)
        }
      }
    })
  }

  grant(ownerId: string, grant: Omit<ContextGrant, 'ownerId' | 'agent'>): string {
    return this.persistGrant(ownerId, grant)
  }

  /** Record owner approval without allowing generic ContextScope reads. */
  grantAgent(
    ownerId: string,
    grant: Omit<ContextGrant, 'ownerId' | 'principalId' | 'agent'>,
    agent: AgentContextGrantBinding,
  ): string {
    return this.persistGrant(ownerId, { ...grant, principalId: `agent:${agent.peerId}`, agent })
  }

  private persistGrant(ownerId: string, grant: Omit<ContextGrant, 'ownerId'>): string {
    if (!grant.principalId.trim() || grant.principalId === ownerId
      || !grant.ticketId.trim() || !grant.attemptId.trim()
      || !grant.allowedRefs.length || !(Date.parse(grant.expiresAt) > Date.parse(this.now()))) {
      throw new UserError('invalid personal context grant')
    }
    return this.store.atomic(() => {
      for (const ref of grant.allowedRefs) {
        const excerpt = this.read({ ownerId, principalId: ownerId }, ref)
        if (grant.agent?.liveGmailExport && !this.gmailProof(excerpt)) {
          throw new UserError('live Gmail grants require a proven Gmail context revision')
        }
      }
      const id = this.store.nextId('context_grant')
      this.store.putDoc(GRANT, id, { ...grant, ownerId })
      return id
    })
  }

  revokeGrant(ownerId: string, grantId: string): boolean {
    return this.store.atomic(() => {
      if (this.store.getDoc<ContextGrant>(GRANT, grantId)?.ownerId !== ownerId) return false
      this.store.deleteDoc(GRANT, grantId)
      return true
    })
  }

  read(scope: ContextScope, ref: ContextRef): ContextExcerpt {
    const item = this.store.getDoc<ContextItem>(ITEM, ref.itemId)
    if (!item || !this.canRead(scope, item, ref)) throw unavailable()
    const record = this.revision(ref)
    if (!record) throw unavailable()
    const text = this.store.getSpill(record.blobId)
    if (text === undefined) throw unavailable()
    const { blobId: _blobId, gmailProof: _gmailProof, ...excerpt } = record
    return { ...excerpt, text, isCurrent: item.currentRevision === ref.revision }
  }

  /** Read through the distinct export purpose after current transport and link validation. */
  readAgentExport(
    ownerId: string,
    request: { ticketId: string; peerId: string; attemptId: string; generation: number; grantId: string; ref: ContextRef },
    current: Pick<AgentContextGrantBinding, 'endpoint' | 'credentialBinding'>,
    mode: 'cached' | 'live-gmail',
  ): { excerpt: ContextExcerpt; gmailProof?: NonNullable<ContextDraft['gmailProof']> } {
    const { grantId, ticketId, attemptId, peerId, generation, ref } = request
    const grant = this.store.getDoc<ContextGrant>(GRANT, grantId)
    const agent = grant?.agent
    const modeAllowed = mode === 'cached'
      ? agent?.cachedExport === 'owner-approved-v1' && !agent.liveGmailExport
      : agent?.liveGmailExport === 'owner-approved-v1' && !agent.cachedExport
    if (!grant || agent?.version !== 1 || !modeAllowed
      || grant.ownerId !== ownerId || grant.principalId !== `agent:${peerId}`
      || grant.ticketId !== ticketId || grant.attemptId !== attemptId
      || agent.peerId !== peerId || agent.generation !== generation
      || agent.endpoint !== current.endpoint || agent.credentialBinding !== current.credentialBinding
      || !(Date.parse(grant.expiresAt) > Date.parse(this.now()))
      || !grant.allowedRefs.some(allowed => allowed.itemId === ref.itemId && allowed.revision === ref.revision)) {
      throw unavailable()
    }
    const excerpt = this.read({ ownerId, principalId: ownerId }, ref)
    if (mode === 'cached') return { excerpt }
    const gmailProof = this.gmailProof(excerpt)
    if (!gmailProof) throw unavailable()
    return { excerpt, gmailProof }
  }

  private gmailProof(excerpt: ContextExcerpt): ContextDraft['gmailProof'] {
    if (excerpt.sourceId !== 'google:gmail' || excerpt.kind !== 'message') return undefined
    const proof = this.revision(excerpt)?.gmailProof
    return proof?.version === 'exact-metadata-v1' && /^[a-f0-9]{64}$/.test(proof.projectionDigest) ? proof : undefined
  }

  readCurrent(scope: ContextScope, itemId: string): ContextExcerpt {
    const item = this.store.getDoc<ContextItem>(ITEM, itemId)
    if (!item) throw unavailable()
    return this.read(scope, { itemId, revision: item.currentRevision })
  }

  search(scope: ContextScope, query: string, limit = 10, projectRef?: string): ContextRef[] {
    const tokens = [...new Set(queryTokens(query))]
    const results: { record: ContextRevision; score: number }[] = []
    for (const item of this.store.listDocs<ContextItem>(ITEM)) {
      const ref = { itemId: item.id, revision: item.currentRevision }
      if (!this.canRead(scope, item, ref)) continue
      const record = this.revision(ref)
      if (!record || (projectRef !== undefined && !record.projectRefs?.includes(projectRef))) continue
      const words = new Set(canonicalTokens(this.store.getSpill(record.blobId) ?? ''))
      const score = tokens.filter(token => words.has(token)).length
      if (!tokens.length || score > 0) results.push({ record, score })
    }
    return results.sort((a, b) => b.score - a.score
      || Date.parse(b.record.observedAt) - Date.parse(a.record.observedAt)
      || a.record.itemId.localeCompare(b.record.itemId))
      .slice(0, Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.trunc(limit) : 10)))
      .map(({ record }) => ({ itemId: record.itemId, revision: record.revision }))
  }

  private canRead(scope: ContextScope, item: ContextItem, ref: ContextRef): boolean {
    if (item.ownerId !== scope.ownerId || !this.isSourceAuthorized(scope.ownerId, item.sourceId, item.sourceBinding)
      || this.store.getDoc(REVOKED, key(item.ownerId, item.sourceId))) {
      return false
    }
    if (scope.principalId === scope.ownerId && !scope.ticketId && !scope.attemptId && !scope.grantId) {
      return true
    }
    const grant = scope.grantId && this.store.getDoc<ContextGrant>(GRANT, scope.grantId)
    return Boolean(grant && !grant.agent && grant.ownerId === scope.ownerId && grant.principalId === scope.principalId
      && grant.ticketId === scope.ticketId && grant.attemptId === scope.attemptId
      && Date.parse(grant.expiresAt) > Date.parse(this.now())
      && grant.allowedRefs.some(allowed => allowed.itemId === ref.itemId && allowed.revision === ref.revision))
  }

  private revision(ref: ContextRef): ContextRevision | undefined {
    return this.store.getDoc<ContextRevision>(REVISION, this.revisionKey(ref))
  }

  private revisionKey(ref: ContextRef): string {
    return key(ref.itemId, String(ref.revision))
  }
}
