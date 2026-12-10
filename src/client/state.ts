import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { validDesktopConversationId } from '../cli/desktop-history.ts'
import type { Store } from '../store/sqlite.ts'
import { ClientBotRegistry } from './registry.ts'

export interface ClientDraft { revision: string; text: string }
export interface DraftRecovery extends ClientDraft { id: string; conversationId: string; expectedRevision: string | null }
export type SaveDraftResult =
  | { status: 'saved'; draft: ClientDraft }
  | { status: 'conflict'; current: ClientDraft | null; currentRevision: string | null; candidate: DraftRecovery }
export interface ClientProject { id: string; root: string; enabled?: boolean; validation?: 'pending' | 'validated' }
export interface ClientPreferences {
  version: 1; theme: 'system' | 'light' | 'dark'; sidebarCollapsed: boolean
  audio?: boolean; notifications?: boolean; inspector?: boolean
  inspectorTab?: 'details' | 'activity' | 'files' | 'changes' | 'tasks' | 'settings'
  sidebarWidth?: number; inspectorWidth?: number
  lastProjectId?: string | null; lastConversationId?: string | null
  terminalHeight?: number; terminalOpen?: boolean
}
/** Pure allowlist validation is also used by explicit native settings import. */
export function validateClientPreferences(input: unknown): ClientPreferences {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('Invalid UI preferences')
  const value = input as Record<string, unknown>
  const optional = ['audio', 'notifications', 'inspector', 'inspectorTab', 'sidebarWidth', 'inspectorWidth', 'lastProjectId', 'lastConversationId', 'terminalHeight', 'terminalOpen']
  if (Object.keys(value).some(key => !['version', 'theme', 'sidebarCollapsed', ...optional].includes(key)) ||
      value.version !== 1 || (typeof value.theme !== 'string' || !['system', 'light', 'dark'].includes(value.theme)) || typeof value.sidebarCollapsed !== 'boolean') throw new Error('Invalid UI preferences')
  for (const key of ['audio', 'notifications', 'inspector', 'terminalOpen']) if (key in value && typeof value[key] !== 'boolean') throw new Error('Invalid UI preference ' + key)
  if ('inspectorTab' in value && (typeof value.inspectorTab !== 'string' || !['details', 'activity', 'files', 'changes', 'tasks', 'settings'].includes(value.inspectorTab))) throw new Error('Invalid inspector tab')
  for (const [key, min, max] of [['sidebarWidth', 80, 328], ['inspectorWidth', 224, 600], ['terminalHeight', 120, 1000]] as const) {
    if (key in value && (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < min || value[key] > max)) throw new Error('Invalid UI preference ' + key)
  }
  if ('lastProjectId' in value && value.lastProjectId !== null && (typeof value.lastProjectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value.lastProjectId))) throw new Error('Invalid selected project')
  if ('lastConversationId' in value && value.lastConversationId !== null && (typeof value.lastConversationId !== 'string' || !validDesktopConversationId(value.lastConversationId))) throw new Error('Invalid selected conversation')
  return { ...value } as unknown as ClientPreferences
}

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

  isLibraryFileStarred(projectId: string, path: string): boolean {
    return this.store.getDoc<{ starred: boolean }>('client_library_star_v1', JSON.stringify([projectId, path]))?.starred === true
  }

  setLibraryFileStarred(projectId: string, path: string, starred: boolean): void {
    const key = JSON.stringify([projectId, path])
    if (starred) this.store.putDoc('client_library_star_v1', key, { starred })
    else this.store.deleteDoc('client_library_star_v1', key)
  }

  /** A registered Bot's Web composer aliases its native conversation identity. */
  composerKey(key: string): string {
    if (!key.startsWith('bot:')) return key
    const profile = new ClientBotRegistry(this.store).getProfile(key.slice(4))
    if (!profile) throw new Error('Unknown composer Bot')
    return profile.conversationId
  }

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

  /** Assignment identities only; project roots remain behind the validated project projection. */
  listProjectAssignments(): Record<string, string> {
    return this.store.readSnapshot(() => {
      const ready = new Set(this.listProjects().filter(project => project.enabled === true && project.validation === 'validated').map(project => project.id))
      return Object.fromEntries(this.store.listDocIdsByPrefix(ASSIGNMENT, '').flatMap(conversationId => {
        const assignment = this.store.getDoc<{ projectId: string }>(ASSIGNMENT, conversationId)
        return assignment && ready.has(assignment.projectId) ? [[conversationId, assignment.projectId]] : []
      }))
    })
  }

  projectForConversation(conversationId: string): ClientProject | null {
    conversation(conversationId)
    const assignment = this.store.getDoc<{ projectId: string }>(ASSIGNMENT, conversationId)
    return assignment ? this.store.getDoc<ClientProject>(PROJECT, assignment.projectId) ?? null : null
  }

  readPreferences(): ClientPreferences {
    return this.store.getDoc<ClientPreferences>(PREFERENCES, 'shared') ?? { version: 1, theme: 'system', sidebarCollapsed: false }
  }

  /** Atomic field patches preserve concurrent independent edits from two hosts. */
  patchPreferences(input: unknown): ClientPreferences {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      || (input as Record<string, unknown>).version !== 1) throw new Error('Invalid UI preference patch')
    return this.store.atomic(() => {
      const preferences = validateClientPreferences({ ...this.readPreferences(), ...input })
      this.store.putDoc(PREFERENCES, 'shared', preferences)
      return preferences
    }, 'immediate')
  }

  savePreferences(input: unknown): ClientPreferences {
    const validated = validateClientPreferences(input)
    return this.store.atomic(() => {
      // Older three-field clients cannot erase optional preferences saved by another host.
      const preferences = validateClientPreferences({ ...this.readPreferences(), ...validated })
      this.store.putDoc(PREFERENCES, 'shared', preferences)
      return preferences
    }, 'immediate')
  }
}
