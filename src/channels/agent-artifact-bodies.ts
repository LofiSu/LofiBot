import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { UserError } from '../shared/errors.ts'
import type { Store } from '../store/sqlite.ts'
import type {
  AgentArtifactMessage,
  AgentArtifactMetadata,
  AgentCollaborationArtifact,
  AgentCollaborationAttempt,
} from './agent-collaboration.ts'

const RECEIPT_KIND = 'agent_artifact_body'
const CHUNK_KIND = 'agent_artifact_body_chunk'
export const AGENT_ARTIFACT_BODY_LIMIT = 8 * 1024 * 1024
const CHUNK_SIZE = 64 * 1024
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
const DIGEST = /^[a-f0-9]{64}$/

export interface ProducerArtifactScope {
  instanceId: string
  peerId: string
  attemptId: string
  generation: number
  artifactId: string
}

export interface AgentArtifactBodyScope extends ProducerArtifactScope {
  ticketId: string
}

type TicketLink = Omit<AgentArtifactBodyScope, 'artifactId'> & { attemptKey: string }

export interface AgentArtifactDeclaration {
  messageId: string
  sizeBytes: number
  sha256: string
}

interface Binding extends AgentArtifactDeclaration {
  key: string
}

function sameArtifact(left: AgentArtifactMetadata, right: AgentArtifactMetadata): boolean {
  return left.id === right.id && left.label === right.label && left.mediaType === right.mediaType
    && left.sizeBytes === right.sizeBytes && left.sha256 === right.sha256
}

function bindingFor(store: Store, scope: AgentArtifactBodyScope | ProducerArtifactScope): Binding {
  const { instanceId, peerId, attemptId, generation, artifactId } = scope
  const ticketId = 'ticketId' in scope ? scope.ticketId : undefined
  if (![instanceId, peerId, attemptId, ...(ticketId === undefined ? [] : [ticketId])].every(id => SCOPE_ID.test(id))
    || !ARTIFACT_ID.test(artifactId) || !Number.isInteger(generation) || generation < 1 || generation > 4) {
    throw new UserError('invalid Agent artifact body scope')
  }
  const direction = ticketId === undefined ? 'incoming' : 'outgoing'
  const attemptKey = JSON.stringify([instanceId, direction, peerId, attemptId])
  if ('ticketId' in scope) verifyTicketLink(store, scope, attemptKey)
  const attempt = store.getDoc<AgentCollaborationAttempt>('agent_collaboration_attempt', attemptKey)
  if (!attempt || attempt.instanceId !== instanceId || attempt.peerId !== peerId || attempt.attemptId !== attemptId
    || attempt.direction !== direction || attempt.generation !== generation) {
    throw new UserError('current Agent artifact attempt generation is unavailable')
  }
  const declarations = attempt.artifacts?.filter(artifact => artifact.artifact.id === artifactId
    && artifact.reportedBy === (direction === 'incoming' ? instanceId : peerId)
    && artifact.assurance === (direction === 'incoming' ? 'local_declared' : 'peer_declared')
    && artifact.attemptId === attemptId && artifact.generation === generation) ?? []
  const declared: AgentCollaborationArtifact | undefined = declarations[0]
  if (declarations.length !== 1 || !declared) throw new UserError('signed Agent artifact declaration is unavailable')
  const eventKey = JSON.stringify([instanceId, direction, peerId, attemptId, generation, declared.messageId])
  const event = store.getDoc<AgentArtifactMessage>('agent_collaboration_event', eventKey)
  if (event?.kind !== 'artifact' || event.attemptId !== attemptId || event.generation !== generation
    || event.messageId !== declared.messageId || !sameArtifact(event.artifact, declared.artifact)) {
    throw new UserError('signed Agent artifact declaration is unavailable')
  }
  const { sizeBytes, sha256 } = declared.artifact
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > AGENT_ARTIFACT_BODY_LIMIT || !DIGEST.test(sha256)) {
    throw new UserError('Agent artifact body declaration exceeds the supported 8 MiB limit or is invalid')
  }
  return {
    key: JSON.stringify(ticketId === undefined
      ? ['producer', instanceId, peerId, attemptId, generation, artifactId]
      : [instanceId, peerId, attemptId, generation, ticketId, artifactId]),
    messageId: declared.messageId, sizeBytes, sha256,
  }
}

function verifyTicketLink(store: Store, scope: AgentArtifactBodyScope, attemptKey: string): void {
  const { instanceId, peerId, attemptId, generation, ticketId } = scope
  const linkKey = JSON.stringify([instanceId, peerId, attemptId, generation])
  const link = store.getDoc<TicketLink>('agent_collaboration_ticket', linkKey)
  if (!link || link.instanceId !== instanceId || link.peerId !== peerId || link.attemptId !== attemptId
    || link.generation !== generation || link.ticketId !== ticketId || link.attemptKey !== attemptKey
    || !store.getReceiptTicket(ticketId)) {
    throw new UserError('exact Agent artifact Ticket link is unavailable')
  }
}

export function getAgentArtifactDeclaration(store: Store, scope: AgentArtifactBodyScope): AgentArtifactDeclaration {
  const { messageId, sizeBytes, sha256 } = store.readSnapshot(() => bindingFor(store, scope))
  return { messageId, sizeBytes, sha256 }
}

/** The staging descriptor has no pathname after opening. Process exit reclaims its blocks. */
function stagingFile(): number {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'lofibot-agent-body-'))
  let fd: number | undefined
  try {
    const file = path.join(dir, 'payload')
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
    fs.unlinkSync(file)
    fs.rmdirSync(dir)
    return fd
  } catch (error) {
    try {
      if (fd !== undefined) fs.closeSync(fd)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    throw error
  }
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0
  while (offset < data.length) {
    const wrote = fs.writeSync(fd, data, offset, data.length - offset)
    if (!wrote) throw new Error('short Agent artifact staging write')
    offset += wrote
  }
}

async function stageInput(input: Readable, fd: number, binding: Binding): Promise<void> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new UserError('Agent artifact input must be bytes')
    bytes += chunk.length
    if (bytes > binding.sizeBytes) throw new UserError('Agent artifact body exceeds declared size')
    hash.update(chunk)
    writeAll(fd, chunk)
  }
  if (bytes !== binding.sizeBytes || hash.digest('hex') !== binding.sha256) {
    throw new UserError('Agent artifact body does not match declared size and SHA-256')
  }
}

function sameBinding(left: Binding, right: Binding): boolean {
  return left.key === right.key && left.messageId === right.messageId
    && left.sizeBytes === right.sizeBytes && left.sha256 === right.sha256
}

function chunkKey(binding: Binding, offset: number): string {
  return `${binding.key}:${offset}`
}

function verifiedChunks(store: Store, binding: Binding, fd?: number): void {
  const hash = createHash('sha256')
  for (let offset = 0; offset < binding.sizeBytes; offset += CHUNK_SIZE) {
    const expected = Math.min(CHUNK_SIZE, binding.sizeBytes - offset)
    const record = store.getDoc<{ bytes: string }>(CHUNK_KIND, chunkKey(binding, offset))
    const encoded = record?.bytes
    if (typeof encoded !== 'string' || encoded.length !== 4 * Math.ceil(expected / 3)) {
      throw new UserError('stored Agent artifact body is incomplete or corrupt')
    }
    const data = Buffer.from(encoded, 'base64')
    if (data.length !== expected || data.toString('base64') !== encoded) {
      throw new UserError('stored Agent artifact body is incomplete or corrupt')
    }
    hash.update(data)
    if (fd !== undefined) writeAll(fd, data)
  }
  if (hash.digest('hex') !== binding.sha256) throw new UserError('stored Agent artifact body SHA-256 does not match')
}

function publishChunks(store: Store, binding: Binding, fd: number): void {
  const buffer = Buffer.alloc(CHUNK_SIZE)
  for (let offset = 0; offset < binding.sizeBytes; offset += CHUNK_SIZE) {
    const expected = Math.min(CHUNK_SIZE, binding.sizeBytes - offset)
    let read = 0
    while (read < expected) {
      const bytes = fs.readSync(fd, buffer, read, expected - read, offset + read)
      if (!bytes) throw new Error('short Agent artifact staging read')
      read += bytes
    }
    store.putDoc(CHUNK_KIND, chunkKey(binding, offset), { bytes: buffer.subarray(0, expected).toString('base64') })
  }
  store.putDoc(RECEIPT_KIND, binding.key, binding)
}

export async function importAgentArtifactBody(
  store: Store, scope: AgentArtifactBodyScope | ProducerArtifactScope, input: Readable, authorizePublication?: () => void,
) {
  let fd: number | undefined
  try {
    const binding = store.readSnapshot(() => bindingFor(store, scope))
    const staging = stagingFile()
    fd = staging
    await stageInput(input, staging, binding)
    const status = store.atomic(() => {
      // Reserve a writer before reading scoped evidence and publishing chunks.
      store.nextId('agent_artifact_body_transaction')
      authorizePublication?.()
      if (!sameBinding(binding, bindingFor(store, scope))) throw new UserError('Agent artifact declaration changed during import')
      const previous = store.getDoc<Binding>(RECEIPT_KIND, binding.key)
      if (previous) {
        if (!sameBinding(previous, binding)) throw new UserError('stored Agent artifact conflicts with this declaration')
        verifiedChunks(store, binding)
        return 'duplicate'
      }
      publishChunks(store, binding, staging)
      return 'stored'
    })
    return { status, artifactId: scope.artifactId, sizeBytes: binding.sizeBytes, sha256: binding.sha256 }
  } catch (error) {
    if (error instanceof UserError) throw error
    throw new UserError('could not import Agent artifact body')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export async function readAgentArtifactBody(store: Store, scope: AgentArtifactBodyScope | ProducerArtifactScope, output: Writable,
  request?: { declaration: AgentArtifactDeclaration; ready: (sizeBytes: number) => void },): Promise<void> {
  let fd: number | undefined
  try {
    const binding = store.readSnapshot(() => {
      const binding = bindingFor(store, scope)
      if (request && !sameBinding(binding, { key: binding.key, ...request.declaration })) {
        throw new UserError('Agent artifact declaration does not match the request')
      }
      const receipt = store.getDoc<Binding>(RECEIPT_KIND, binding.key)
      if (!receipt) throw new UserError('verified Agent artifact body is unavailable')
      if (!sameBinding(receipt, binding)) throw new UserError('stored Agent artifact conflicts with this declaration')
      fd = stagingFile()
      verifiedChunks(store, binding, fd)
      return binding
    })
    request?.ready(binding.sizeBytes)
    await pipeline(fs.createReadStream('', { fd, autoClose: false, start: 0 }), output, { end: false })
  } catch (error) {
    if (error instanceof UserError) throw error
    throw new UserError('could not read Agent artifact body')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
