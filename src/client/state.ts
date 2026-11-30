import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { validDesktopConversationId } from '../cli/desktop-history.ts'
import type { Store } from '../store/sqlite.ts'

export interface ClientDraft { revision: string; text: string }
export interface DraftRecovery extends ClientDraft { id: string; conversationId: string; expectedRevision: string | null }
export type SaveDraftResult =
  | { status: 'saved'; draft: ClientDraft }
  | { status: 'conflict'; current: ClientDraft | null; currentRevision: string | null; candidate: DraftRecovery }
export interface ClientProject { id: string; root: string; enabled?: boolean; validation?: 'pending' | 'validated' }
export interface ClientPreferences { version: 1; theme: 'system' | 'light' | 'dark'; sidebarCollapsed: boolean }

const DRAFT = 'client_draft_v1'
const RECOVERY = 'client_draft_recovery_v1'
const PROJECT = 'client_project_v1'
const ASSIGNMENT = 'client_project_assignment_v1'
const PREFERENCES = 'client_preferences_v1'

function conversation(id: string): void {
  if (typeof id !== 'string' || !validDesktopConversationId(id)) throw new Error('Invalid conversation ID')
}
function identifier(id: string): void {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid state identifier')
}
function revision(value: string | null): void { if (value !== null) identifier(value) }

/** Business state uses the caller's profile Store, never host-specific files or databases. */
export class ClientState {
  constructor(private readonly store: Store) {}

  /** A clear leaves a tombstone: absence of text must not reset CAS history. */
  readDraftState(conversationId: string): { draft: ClientDraft | null; revision: string | null } {
    conversation(conversationId)
    const record = this.store.getDoc<ClientDraft & { cleared?: boolean }>(DRAFT, conversationId)
    return { draft: record && !record.cleared ? { revision: record.revision, text: record.text } : null,
      revision: record?.revision ?? null }
  }

  readDraft(conversationId: string): ClientDraft | null {
    return this.readDraftState(conversationId).draft
  }

  saveDraft(conversationId: string, text: string, expectedRevision: string | null): SaveDraftResult {
    conversation(conversationId)
    revision(expectedRevision)
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1_048_576) throw new Error('Draft exceeds 1 MiB')
    return this.store.atomic(() => {
      const { draft: current, revision: currentRevision } = this.readDraftState(conversationId)
      if (currentRevision !== expectedRevision) {
        const id = randomUUID()
        const candidate: DraftRecovery = { id, revision: id, conversationId, text, expectedRevision }
        this.store.putDoc(RECOVERY, id, candidate)
        return { status: 'conflict', current, currentRevision, candidate }
      }
      const draft = { revision: randomUUID(), text }
      this.store.putDoc(DRAFT, conversationId, draft)
      return { status: 'saved', draft }
    }, 'immediate')
  }

  /** A send may clear only the exact draft it submitted; recovery is explicitly discarded separately. */
  clearDraft(conversationId: string, expectedRevision: string): boolean {
    conversation(conversationId)
    identifier(expectedRevision)
    return this.store.atomic(() => {
      if (this.readDraft(conversationId)?.revision !== expectedRevision) return false
      this.store.putDoc(DRAFT, conversationId, { revision: randomUUID(), text: '', cleared: true })
      return true
    }, 'immediate')
  }

  listRecovery(conversationId: string): DraftRecovery[] {
    conversation(conversationId)
    return this.store.listDocs<DraftRecovery>(RECOVERY).filter(item => item.conversationId === conversationId)
  }

  discardRecovery(conversationId: string, id: string): boolean {
    conversation(conversationId)
    identifier(id)
    return this.store.atomic(() => {
      if (this.store.getDoc<DraftRecovery>(RECOVERY, id)?.conversationId !== conversationId) return false
      this.store.deleteDoc(RECOVERY, id)
      return true
    }, 'immediate')
  }

  /** Trusted capability boundary only: caller must verify existence, realpath and Git root first.
   * This metadata API deliberately does not read arbitrary filesystem paths or run Git.
   */
  registerValidatedProjectRoot(root: string): ClientProject {
    if (typeof root !== 'string' || root.length > 4096 || root.includes('\0') ||
        !path.isAbsolute(root) || path.normalize(root) !== root) throw new Error('Expected validated canonical project root')
    return this.store.atomic(() => {
      const existing = this.listProjects().find(project => project.root === root)
      if (existing?.enabled === true && existing.validation === 'validated') return existing
      const project: ClientProject = { ...(existing ?? {}), id: existing?.id ?? randomUUID(), root, enabled: true, validation: 'validated' }
      this.store.putDoc(PROJECT, project.id, project)
      return project
    }, 'immediate')
  }

  listProjects(): ClientProject[] { return this.store.listDocs<ClientProject>(PROJECT) }

  assignConversation(conversationId: string, projectId: string): void {
    conversation(conversationId)
    identifier(projectId)
    this.store.atomic(() => {
      if (!this.store.getDoc<ClientProject>(PROJECT, projectId)) throw new Error('Unknown project')
      const existing = this.store.getDoc<{ projectId: string }>(ASSIGNMENT, conversationId)
      if (existing && existing.projectId !== projectId) throw new Error('Conversation belongs to another project')
      this.store.putDoc(ASSIGNMENT, conversationId, { projectId })
    }, 'immediate')
  }

  projectForConversation(conversationId: string): ClientProject | null {
    conversation(conversationId)
    const assignment = this.store.getDoc<{ projectId: string }>(ASSIGNMENT, conversationId)
    return assignment ? this.store.getDoc<ClientProject>(PROJECT, assignment.projectId) ?? null : null
  }

  readPreferences(): ClientPreferences {
    return this.store.getDoc<ClientPreferences>(PREFERENCES, 'shared') ?? { version: 1, theme: 'system', sidebarCollapsed: false }
  }

  savePreferences(input: unknown): ClientPreferences {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('Invalid UI preferences')
    const value = input as Record<string, unknown>
    if (Object.keys(value).length !== 3 || Object.keys(value).some(key => !['version', 'theme', 'sidebarCollapsed'].includes(key)) ||
        value.version !== 1 || !['system', 'light', 'dark'].includes(value.theme as string) ||
        typeof value.sidebarCollapsed !== 'boolean') throw new Error('Invalid UI preferences')
    const preferences: ClientPreferences = { version: 1, theme: value.theme as ClientPreferences['theme'], sidebarCollapsed: value.sidebarCollapsed }
    return this.store.atomic(() => {
      this.store.putDoc(PREFERENCES, 'shared', preferences)
      return preferences
    }, 'immediate')
  }
}
