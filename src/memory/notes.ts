import { advanceDreamCheckpoint, checkpointIsCurrent, type DreamCheckpoint } from './progress.ts'
import { memoryImage, type MemoryImage } from './image.ts'
import { canonicalTokens, queryTokens } from './text.ts'
import { createHash, randomUUID } from 'node:crypto'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'
import type { ConsolidatedClaims } from './claims.ts'
import { DEFAULT_EMBEDDING_FLOOR, type EmbeddingPort } from './embedding.ts'
import { NoteVectorIndex } from './note-vectors.ts'

const ROOT = '/memories'
export const CONSOLIDATED_MEMORY_PATH = '/memories/wiki/runtime.md'
const WIKI_PREFIX = ROOT + '/wiki/'
const INDEX_PATH = ROOT + '/MEMORY.md'
const DOCUMENT_KIND = 'memory_notes'
const MAX_PATH_CHARS = 240
const MAX_FILES = 128
const MAX_SCOPE_BYTES = 512 * 1024
const MAX_FILE_BYTES = 64 * 1024
const MAX_LINE_BYTES = 4 * 1024
const MAX_VIEW_CHARS = 16_000
const MAX_INDEX_LINES = 200
const MAX_INDEX_BYTES = 25 * 1024
const INDEX_LIMIT_DESCRIPTION = 'the injection limit (200 lines or 25 KiB)'

export interface MemoryRetrievalOptions {
  embedding?: EmbeddingPort | false
  embeddingFloor?: number
}

export interface Note {
  path: string
  text: string
  claims?: ConsolidatedClaims
  image?: MemoryImage
}

export interface WikiChange {
  pages: Note[]
  remove: string[]
  promote?: string[]
}

const TOPIC_START = '<!-- managed-memory-topics -->'
const TOPIC_END = '<!-- /managed-memory-topics -->'

interface NotesDocument {
  files: Note[]
  revision?: string
}

export class SavedMemoryIndexOverflow extends UserError {}

export function memoryNoteResult(outcome: { result: string; overflow?: boolean }): string {
  if (outcome.overflow) {
    throw new SavedMemoryIndexOverflow(
      `MEMORY.md was saved but exceeds ${INDEX_LIMIT_DESCRIPTION}. Please shorten it by moving details to topic notes.`,
    )
  }
  return outcome.result
}

interface DreamDraft {
  scope: string
  sessionId: string
  source: 'manual' | 'automatic'
  before: Note[]
  beforeRevision?: string
  after: Note[]
  publishedRevision?: string
  checkpoint?: DreamCheckpoint
  status: 'pending' | 'published' | 'discarded' | 'restored'
}

const DRAFT_KIND = 'memory_dream_draft'
const DRAFT_HISTORY_KIND = 'memory_dream_history'
const PENDING_AUTO_DREAM_KIND = 'memory_dream_pending'
const MAX_DRAFT_HISTORY = 20

/** Model-facing paths are virtual. Only an explicit owner import supplies image bytes. */
export class MemoryNotes {
  private readonly vectors: NoteVectorIndex
  private readonly embeddingFloor: number

  constructor(
    private readonly store: Store,
    private readonly redact: (text: string) => string,
    options: MemoryRetrievalOptions = {},
  ) {
    this.vectors = new NoteVectorIndex(store, options.embedding || undefined)
    this.embeddingFloor = Number.isFinite(options.embeddingFloor)
      ? Math.max(0, Math.min(1, options.embeddingFloor!)) : DEFAULT_EMBEDDING_FLOOR
  }

  importImage(scope: string, destination: unknown, bytes: Buffer): string {
    const id = scopeId(scope)
    const path = this.path(destination)
    const image = memoryImage(path, bytes)
    const digest = createHash('sha256').update(bytes).digest('hex')
    return this.store.atomic(() => {
      const files = this.load(id)
      assertAvailable(files, path)
      files.push({ path, image, text: `Stored image (${image.mediaType}, ${image.bytes} bytes, SHA-256 ${digest}).` })
      validateLimits(files)
      this.writeSnapshot(id, files)
      return `Imported ${path}`
    })
  }

  async prepareIndex(scope: string, query?: string): Promise<void> {
    if (!query?.trim()) return
    const id = scopeId(scope)
    const sources = this.load(id).filter(file => file.path !== INDEX_PATH && !file.image)
      .map(file => ({ path: this.redact(file.path), text: this.redact(file.text) }))
    await this.vectors.prepare(id, sources, this.redact(query).slice(0, 8_000))
  }

  readIndex(scope: string, query?: string): string | undefined {
    const files = this.load(scopeId(scope))
    const index = files.find(file => file.path === INDEX_PATH)
    const consolidated = files.find(file => file.path === CONSOLIDATED_MEMORY_PATH)?.text
    const pointer = consolidated ? `Background-consolidated knowledge: ${CONSOLIDATED_MEMORY_PATH}` : ''
    const startup = [pointer, index && indexPrefix(this.redact(index.text))].filter(Boolean).join('\n') || undefined
    return query?.trim() ? this.selectContext(scopeId(scope), files, query, startup) : startup
  }

  /** Select within the existing scope snapshot, using the shared retrieval vocabulary.
   * This is an injection selector, not a second persistent index or search store. */
  private selectContext(scope: string, files: Note[], query: string, startup: string | undefined): string | undefined {
    const needles = new Set(queryTokens(this.redact(query).slice(0, 8_000)))
    if (!needles.size) return startup
    const score = (text: string): number => {
      const words = new Set(canonicalTokens(this.redact(text)))
      return [...needles].filter(word => words.has(word)
        || (/\p{Script=Han}/u.test(word) && [...words].some(candidate => candidate.length >= 2
          && (candidate.includes(word) || word.includes(candidate))))).length
    }
    const candidates = files.filter(file => file.path !== INDEX_PATH && !file.image)
    const similarities = this.vectors.similarities(scope,
      candidates.map(file => ({ path: file.path, text: this.redact(file.text) })),
      this.redact(query).slice(0, 8_000))
    const ranked = candidates
      .map(file => ({ file, score: score(file.path + '\n' + file.text), similarity: similarities.get(file.path) ?? 0 }))
      .filter(hit => hit.score > 0 || (hit.similarity > 0 && hit.similarity >= this.embeddingFloor))
      .sort((a, b) => b.score - a.score || b.similarity - a.similarity || a.file.path.localeCompare(b.file.path))
      .slice(0, 4)
    const selected = new Map(ranked.map(hit => [hit.file.path, hit.file]))
    // Existing Wiki links provide one bounded association hop, never a new scope.
    for (const { file } of ranked) {
      for (const [, target] of file.text.matchAll(/\]\((\/memories\/[^\s)#]+)(?:#[^\s)]*)?\)/g)) {
        const related = files.find(candidate => candidate.path === target && !candidate.image)
        if (related && selected.size < 6) selected.set(related.path, related)
      }
    }
    const excerpts = [...selected.values()].map(file => {
      const text = this.redact(file.text)
      const lines = text.split('\n')
      const prefix = lines.slice(0, 24).join('\n').slice(0, 1_200)
      const excerpt = prefix !== text ? prefix + '\n[Excerpt; read the note for details.]' : text
      return `Note ${file.path} (reference data):\n${excerpt}`
    })
    // The owner's curated index remains lightweight navigation on Continue/resume.
    // Only detailed note bodies are selected by the query.
    const context = [...excerpts, startup].filter(Boolean).join('\n')
    return context ? indexPrefix(context) : undefined
  }

  revision(scope: string): string | undefined {
    return this.loadDocument(scopeId(scope)).revision
  }

  readConsolidated(scope: string): string | undefined {
    return this.load(scopeId(scope)).find(file => file.path === CONSOLIDATED_MEMORY_PATH)?.text
  }

  readConsolidatedClaims(scope: string): ConsolidatedClaims | undefined {
    return this.load(scopeId(scope)).find(file => file.path === CONSOLIDATED_MEMORY_PATH)?.claims
  }

  readEditableNotes(scope: string): Note[] {
    return this.load(scopeId(scope)).filter(file => file.path !== CONSOLIDATED_MEMORY_PATH
      && !file.image && file.path.endsWith('.md') && file.text.length <= 1_200)
      .slice(0, 6)
      .map(file => ({ path: file.path, text: this.redact(file.text) }))
  }

  readWikiSnapshot(scope: string): Note[] {
    return this.load(scopeId(scope))
  }

  /** Caller owns a transaction including scope, cursor and snapshot checks. */
  applyConsolidation(
    scope: string, sessionId: string, page: string | undefined, edits: Note[],
    wiki?: WikiChange, claims?: ConsolidatedClaims, checkpoint?: DreamCheckpoint,
  ): void {
    const id = scopeId(scope)
    const original = this.loadDocument(id)
    const files = original.files.map(file => ({ ...file }))
    if (page !== undefined) {
      const note = files.find(file => file.path === CONSOLIDATED_MEMORY_PATH)
      const safePage = this.redact(inputText(page, 'consolidated memory'))
      if (note) {
        note.text = safePage
        note.claims = claims
      } else {
        assertAvailable(files, CONSOLIDATED_MEMORY_PATH)
        files.push({ path: CONSOLIDATED_MEMORY_PATH, text: safePage, claims })
      }
    }
    for (const { path, text } of edits) getFile(files, path).text = this.redact(inputText(text, 'consolidated note'))
    if (wiki) this.applyWiki(files, wiki)
    validateLimits(files)
    this.recordDraft(id, sessionId, original, files, checkpoint === undefined, 'automatic', checkpoint)
  }

  private applyWiki(files: Note[], wiki: WikiChange): void {
    const topicPath = (value: string): string => {
      const path = this.path(value)
      if (!path.startsWith(WIKI_PREFIX) || !path.endsWith('.md') || path.includes(' ')
        || path === CONSOLIDATED_MEMORY_PATH) throw new UserError('Invalid Wiki topic path')
      return path
    }
    const remove = new Set(wiki.remove.map(topicPath))
    const edited = new Set<string>()
    for (const path of remove) getFile(files, path)
    files.splice(0, files.length, ...files.filter(file => !remove.has(file.path)))
    for (const page of wiki.pages) {
      const path = topicPath(page.path)
      if (remove.has(path) || edited.has(path)) throw new UserError('Conflicting Wiki changes')
      edited.add(path)
      const text = this.redact(inputText(page.text, 'Wiki page'))
      const original = files.find(file => file.path === path)
      if (original) original.text = text
      else {
        assertAvailable(files, path)
        files.push({ path, text })
      }
    }

    if (wiki.promote !== undefined) {
      const promoted = [...new Set(wiki.promote.map(topicPath))]
      for (const path of promoted) getFile(files, path)
      const index = files.find(file => file.path === INDEX_PATH)
      const body = (index?.text ?? '').replace(
        /^<!-- managed-memory-topics -->\n[\s\S]*?^<!-- \/managed-memory-topics -->(?:\n|$)/gm, '',
      ).trimEnd()
      const links = promoted.map(path => `- [${path.split('/').at(-1)!.slice(0, -3)}](${path})`)
      const section = links.length ? [TOPIC_START, '## Topics', ...links, TOPIC_END].join('\n') : ''
      const text = [body, section].filter(Boolean).join('\n\n')
      if (indexPrefix(text) !== text) {
        throw new UserError('Promoted Wiki index exceeds the memory injection budget')
      }
      if (index) index.text = text
      else if (text) {
        assertAvailable(files, INDEX_PATH)
        files.push({ path: INDEX_PATH, text })
      }
      edited.add(INDEX_PATH)
    }

    const existing = new Set(files.map(file => file.path))
    for (const file of files) {
      for (const [, target] of file.text.matchAll(/\]\((\/memories\/[^\s)#]+)(?:#[^\s)]*)?\)/g)) {
        if (target && !existing.has(target) && (edited.has(file.path) || remove.has(target))) {
          throw new UserError('Wiki changes would leave a broken memory link')
        }
      }
    }
  }

  execute(scope: string, args: Record<string, unknown>, captureImage?: (image: MemoryImage) => void): string {
    return memoryNoteResult(this.executeWithFeedback(scope, args, captureImage))
  }

  executeWithFeedback(
    scope: string, args: Record<string, unknown>, captureImage?: (image: MemoryImage) => void,
  ): { result: string; overflow?: boolean } {
    const id = scopeId(scope)
    if (args.command === 'view') {
      const path = this.path(args.path)
      const files = this.load(id)
      const image = captureImage && files.find(file => file.path === path)?.image
      if (image) captureImage(image)
      return { result: view(files, path, args.view_range, this.redact) }
    }

    const { result, index } = this.store.atomic(() => {
      const files = this.load(id)
      const oldIndex = files.find(file => file.path === INDEX_PATH)?.text
      const result = this.mutate(files, args)
      validateLimits(files)
      this.writeSnapshot(id, files)
      const index = files.find(file => file.path === INDEX_PATH)?.text
      return { result, index: index === oldIndex ? undefined : index }
    })
    if (index === undefined) return { result }
    if (indexPrefix(index) !== index) return { result, overflow: true }
    return { result: result + indexWriteReminder(index) }
  }

  beginDraft(scope: string, sessionId: string) {
    const id = scopeId(scope)
    const original = this.loadDocument(id)
    const before = original.files
    let files = before
    return {
      execute: (args: Record<string, unknown>): string => {
        if (args.command === 'view') return view(files, this.path(args.path), args.view_range, this.redact)
        const oldIndex = files.find(file => file.path === INDEX_PATH)?.text
        const next = files.map(file => ({ ...file }))
        const result = this.mutate(next, args)
        validateLimits(next)
        files = next
        const index = next.find(file => file.path === INDEX_PATH)?.text
        if (index === undefined || index === oldIndex) return result
        if (indexPrefix(index) !== index) return memoryNoteResult({ result, overflow: true })
        return result + indexWriteReminder(index)
      },
      save: (publish: boolean): string => this.recordDraft(id, sessionId, original, files, publish, 'manual'),
    }
  }

  private recordDraft(
    id: string, sessionId: string, original: NotesDocument, after: Note[], publish: boolean,
    source: DreamDraft['source'], checkpoint?: DreamCheckpoint,
  ): string {
    const draftId = randomUUID()
    const draft: DreamDraft = {
      scope: id, sessionId, source, before: original.files, beforeRevision: original.revision,
      after, status: 'pending', checkpoint,
    }
    if (publish) {
      draft.publishedRevision = this.replaceSnapshot(id, original.revision, after)
      draft.status = 'published'
    }
    const history = this.store.getDoc<string[]>(DRAFT_HISTORY_KIND, id) ?? []
    history.push(draftId)
    for (const oldId of history.splice(0, Math.max(0, history.length - MAX_DRAFT_HISTORY))) {
      this.store.deleteDoc(DRAFT_KIND, oldId)
    }
    this.store.putDoc(DRAFT_KIND, draftId, draft)
    this.store.putDoc(DRAFT_HISTORY_KIND, id, history)
    if (!publish && source === 'automatic') this.store.putDoc(PENDING_AUTO_DREAM_KIND, id, draftId)
    return draftId
  }

  pendingAutomaticDreamOwner(scope: string): string | undefined {
    const id = scopeId(scope)
    const draftId = this.store.getDoc<string>(PENDING_AUTO_DREAM_KIND, id)
    if (!draftId) return undefined
    const draft = this.store.getDoc<DreamDraft>(DRAFT_KIND, draftId)
    return draft?.scope === id && draft.source === 'automatic' && draft.status === 'pending'
      && this.loadDocument(id).revision === draft.beforeRevision
      && draft.checkpoint && checkpointIsCurrent(this.store, scope, draft.sessionId, draft.checkpoint)
      ? draft.sessionId : undefined
  }

  listDrafts(scope: string, sessionId: string) {
    const id = scopeId(scope)
    const history = this.store.getDoc<string[]>(DRAFT_HISTORY_KIND, id) ?? []
    return history.reverse().flatMap(draftId => {
      const draft = this.store.getDoc<DreamDraft>(DRAFT_KIND, draftId)
      return draft?.scope === id && draft.sessionId === sessionId
        ? [{ id: draftId, status: draft.status, source: draft.source }] : []
    })
  }

  reviewDraft(scope: string, sessionId: string, draftId: string, action: 'show' | 'accept' | 'discard' | 'restore') {
    const id = scopeId(scope)
    const draft = this.store.getDoc<DreamDraft>(DRAFT_KIND, draftId)
    if (!draft || draft.scope !== id || draft.sessionId !== sessionId) throw new UserError('Dream draft was not found')
    if (action === 'show') {
      const paths = new Set([...draft.before, ...draft.after].map(note => note.path))
      const changes = [...paths].sort().flatMap(path => {
        const before = draft.before.find(note => note.path === path)?.text
        const after = draft.after.find(note => note.path === path)?.text
        return before === after ? [] : [{
          path: this.redact(path),
          before: before === undefined ? null : this.redact(before),
          after: after === undefined ? null : this.redact(after),
        }]
      })
      return { id: draftId, status: draft.status, changes }
    }
    if (action === 'restore') {
      if (draft.status !== 'published') throw new UserError('Only published Dream drafts can be restored')
      this.replaceSnapshot(id, draft.publishedRevision, draft.before)
      draft.status = 'restored'
    } else {
      if (draft.status !== 'pending') throw new UserError('Only pending Dream drafts can be accepted or discarded')
      const checkpoint = draft.checkpoint
      const validCheckpoint = checkpoint && this.store.getDoc<string>(PENDING_AUTO_DREAM_KIND, id) === draftId
        && this.loadDocument(id).revision === draft.beforeRevision
        && checkpointIsCurrent(this.store, scope, sessionId, checkpoint)
      if (action === 'accept') {
        if (checkpoint && !validCheckpoint) throw new UserError('Memory changed while Dreaming; rerun consolidation')
        draft.publishedRevision = this.replaceSnapshot(id, draft.beforeRevision, draft.after)
      }
      if (validCheckpoint) advanceDreamCheckpoint(this.store, scope, sessionId, checkpoint)
      draft.status = action === 'accept' ? 'published' : 'discarded'
    }
    this.store.putDoc(DRAFT_KIND, draftId, draft)
    if (this.store.getDoc<string>(PENDING_AUTO_DREAM_KIND, id) === draftId) {
      this.store.deleteDoc(PENDING_AUTO_DREAM_KIND, id)
    }
    return { id: draftId, status: draft.status }
  }

  private replaceSnapshot(id: string, revision: string | undefined, files: Note[]): string {
    if (this.loadDocument(id).revision !== revision) {
      throw new UserError('Memory changed while Dreaming; rerun consolidation')
    }
    return this.writeSnapshot(id, files)
  }

  private writeSnapshot(id: string, files: Note[]): string {
    return this.store.atomic(() => {
      const revision = randomUUID()
      this.store.putDoc(DOCUMENT_KIND, id, { files, revision })
      // Vectors are digest-checked against this snapshot on every read. Keep
      // unchanged entries so an edit does not resend the entire scope remotely.
      return revision
    })
  }

  private loadDocument(id: string): NotesDocument {
    return this.store.getDoc<NotesDocument>(DOCUMENT_KIND, id) ?? { files: [] }
  }

  private load(id: string): Note[] {
    return this.loadDocument(id).files
  }

  private path(value: unknown): string {
    if (typeof value !== 'string' || value.length > MAX_PATH_CHARS || this.redact(value) !== value) {
      throw new UserError('Invalid memory path')
    }
    if (value === ROOT) return value
    if (!value.startsWith(ROOT + '/')) throw new UserError('Memory path must be under /memories')
    for (const name of value.slice(ROOT.length + 1).split('/')) {
      if (name.length === 0 || name.startsWith('.') || name === 'node_modules'
        || name.trim() !== name || /[^\p{L}\p{M}\p{N}._+ -]/u.test(name)) {
        throw new UserError('Invalid memory path component')
      }
    }
    return value
  }

  private mutate(files: Note[], args: Record<string, unknown>): string {
    if (args.command === 'rename') {
      const source = this.path(args.old_path)
      const target = this.path(args.new_path)
      assertNonRoot(source)
      assertNonRoot(target)
      const moving = files.filter(file => atOrBelow(file.path, source))
      if (!moving.length) throw missing(source)
      if (target.startsWith(source + '/')) throw new UserError('Cannot move a memory directory into its descendant')
      assertAvailable(files, target)
      for (const file of moving) {
        const next = this.path(target + file.path.slice(source.length))
        if (file.image && !(file.image.mediaType === 'image/png' ? /\.png$/i : /\.jpe?g$/i).test(next)) {
          throw new UserError('Image renames must preserve the image format extension')
        }
        file.path = next
        delete file.claims
      }
      return `Renamed ${source} to ${target}`
    }

    const path = this.path(args.path)
    assertNonRoot(path)
    switch (args.command) {
      case 'create': {
        assertAvailable(files, path)
        const text = inputText(args.file_text, 'file_text')
        files.push({ path, text: this.redact(text) })
        return `Created ${path}`
      }
      case 'delete': {
        const remaining = files.filter(file => !atOrBelow(file.path, path))
        if (remaining.length === files.length) throw missing(path)
        files.splice(0, files.length, ...remaining)
        return `Deleted ${path}`
      }
      case 'str_replace': {
        const file = getFile(files, path)
        if (file.image) throw new UserError('Text edits are unavailable for memory images')
        const oldText = this.redact(inputText(args.old_str, 'old_str'))
        const newText = args.new_str === undefined ? '' : inputText(args.new_str, 'new_str')
        if (oldText.length === 0) throw new UserError('old_str must be non-empty')
        const offset = file.text.indexOf(oldText)
        if (offset < 0) throw new UserError('old_str does not appear in the memory file')
        if (file.text.indexOf(oldText, offset + 1) >= 0) {
          throw new UserError('Multiple occurrences of old_str in the memory file')
        }
        file.text = this.redact(file.text.slice(0, offset) + newText + file.text.slice(offset + oldText.length))
        delete file.claims
        const changedLine = file.text.slice(0, offset).split('\n').length
        return viewText(file, [Math.max(1, changedLine - 2), changedLine + 2], 'Edited memory file')
      }
      case 'insert': {
        const file = getFile(files, path)
        if (file.image) throw new UserError('Text edits are unavailable for memory images')
        const insertLine = args.insert_line
        const lines = fileLines(file.text)
        if (typeof insertLine !== 'number' || !Number.isInteger(insertLine)
          || insertLine < 0 || insertLine > lines.length) {
          throw new UserError(`insert_line must be between 0 and ${lines.length}`)
        }
        const text = inputText(args.insert_text, 'insert_text')
        if (text.length) {
          const withFinalNewline = file.text.endsWith('\n')
            || (insertLine === lines.length && text.endsWith('\n'))
          const joined = [...lines.slice(0, insertLine), ...fileLines(text), ...lines.slice(insertLine)]
          file.text = this.redact(joined.join('\n') + (withFinalNewline ? '\n' : ''))
          delete file.claims
        }
        return `Edited ${path}`
      }
      default:
        throw new UserError('Unsupported memory command')
    }
  }
}

function indexPrefix(text: string): string {
  const lines = fileLines(text)
  const limited = lines.length > MAX_INDEX_LINES ? lines.slice(0, MAX_INDEX_LINES).join('\n') : text
  const bytes = Buffer.from(limited)
  if (bytes.length <= MAX_INDEX_BYTES) return limited

  let end = MAX_INDEX_BYTES
  while ((bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

function indexWriteReminder(text: string): string {
  if (fileLines(text).length >= MAX_INDEX_LINES * 0.9 || Buffer.byteLength(text) >= MAX_INDEX_BYTES * 0.9) {
    return `\nMEMORY.md is approaching ${INDEX_LIMIT_DESCRIPTION}. Keep one line per entry and move details to topic notes.`
  }
  return ''
}

function scopeId(scope: string): string {
  if (!scope) throw new UserError('memory scope is unavailable')
  return createHash('sha256').update(scope).digest('hex')
}

function missing(path: string): UserError {
  return new UserError(`Memory path ${path} does not exist`)
}

function atOrBelow(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent + '/')
}

function assertNonRoot(path: string): void {
  if (path === ROOT) throw new UserError('Cannot modify the memory root')
}

function assertAvailable(files: Note[], path: string): void {
  if (files.some(file => atOrBelow(file.path, path))) throw new UserError(`Memory path ${path} already exists`)
  if (files.some(file => path.startsWith(file.path + '/'))) {
    throw new UserError('The destination parent is a file, so it cannot be used as a directory')
  }
}

function getFile(files: Note[], path: string): Note {
  const file = files.find(file => file.path === path)
  if (!file) throw missing(path)
  return file
}

function inputText(value: unknown, name: string): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_FILE_BYTES || value.includes('\0')) {
    throw new UserError(`${name} must be text up to ${MAX_FILE_BYTES} bytes without NUL characters`)
  }
  return value.replace(/\r\n?/g, '\n')
}

function fileLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()
  return lines
}

function validateLimits(files: Note[]): void {
  if (files.length > MAX_FILES) throw new UserError(`Memory may contain up to ${MAX_FILES} files`)
  let total = 0
  for (const { text, image } of files) {
    if (image) { total += image.bytes; continue }
    const size = Buffer.byteLength(text)
    if (size > MAX_FILE_BYTES) throw new UserError(`A memory file may contain up to ${MAX_FILE_BYTES} bytes`)
    if (fileLines(text).some(line => Buffer.byteLength(line) > MAX_LINE_BYTES)) {
      throw new UserError(`A memory file line may contain up to ${MAX_LINE_BYTES} bytes`)
    }
    total += size
  }
  if (total > MAX_SCOPE_BYTES) throw new UserError(`Memory may contain up to ${MAX_SCOPE_BYTES} bytes per scope`)
}

function view(files: Note[], path: string, range: unknown, redact: (text: string) => string): string {
  const file = files.find(entry => entry.path === path)
  if (file?.image) return redact(file.text)
  if (file) return viewText({ ...file, text: redact(file.text) }, range)
  const descendants = files.filter(entry => entry.path.startsWith(path + '/'))
  if (path !== ROOT && !descendants.length) throw missing(path)

  const sizes = new Map<string, number>([[path, 0]])
  for (const entry of descendants) {
    const bytes = entry.image?.bytes ?? Buffer.byteLength(entry.text)
    const segments = entry.path.slice(path.length + 1).split('/').slice(0, 2)
    let ancestor = path
    for (const segment of segments) {
      ancestor += '/' + segment
      sizes.set(ancestor, (sizes.get(ancestor) ?? 0) + bytes)
    }
    sizes.set(path, sizes.get(path)! + bytes)
  }
  const rows = [...sizes.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([name, size]) => `${sizeLabel(size)}\t${redact(name)}`)
  return [`Memory directory ${path} (up to two levels deep)`, ...rows].join('\n')
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  return `${Math.round(bytes / 102.4) / 10}K`
}

function viewText(file: Note, range: unknown, label = 'Memory file'): string {
  return viewRows(`${label} ${file.path}`, fileLines(file.text), range)
}

function viewRows(header: string, lines: string[], range: unknown): string {
  let start = 1
  let end = lines.length
  if (range !== undefined) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)
      || range[0] < 1 || (range[1] !== -1 && range[1] < range[0])) {
      throw new UserError('view_range must be [start, end] using 1-based lines, or [start, -1]')
    }
    start = range[0]
    end = range[1] === -1 ? lines.length : Math.min(range[1], lines.length)
  }

  const rows = lines.slice(start - 1, end).map((line, index) => `${String(start + index).padStart(6)}\t${line}`)
  return boundedRows(header, rows, shown =>
    `View truncated. Continue with view_range starting at line ${start + shown}.`)
}

function boundedRows(header: string, rows: string[], truncated: (shown: number) => string): string {
  const result = [header]
  let remaining = MAX_VIEW_CHARS - header.length - 128
  for (const row of rows) {
    if (row.length + 1 > remaining) {
      result.push(truncated(result.length - 1))
      break
    }
    result.push(row)
    remaining -= row.length + 1
  }
  return result.join('\n')
}
