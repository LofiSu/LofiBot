import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { UserError } from '../shared/errors.ts'

export interface ArtifactOwner { sessionId: string; ticketId?: string }
export interface McpArtifactLimits {
  maxArtifactBytes: number
  maxCallBytes: number
  maxServerBytes: number
  maxTotalBytes: number
  maxServerArtifacts: number
}
export interface McpArtifact {
  id: string
  bytes: number
  sha256: string
  declaredMimeType: string
  detectedMimeType?: string
  verification: 'signature' | 'unverified'
  createdAt: string
  retention: 'retained' | 'released'
  referenceCount?: number
  releasedAt?: string
  scope: 'session' | 'unscoped'
  owner?: ArtifactOwner
}
export interface ArtifactInput { mimeType: string; text?: string; base64?: string }
export interface ArtifactView { server: string; id: string; metadata: McpArtifact; text?: string; truncated: boolean }
export interface ArtifactRelease { server: string; id: string; status: 'released' }
interface StoredArtifact { path: string; metadata: McpArtifact }
const DEFAULT_LIMITS: McpArtifactLimits = {
  maxArtifactBytes: 4 * 1024 * 1024, maxCallBytes: 8 * 1024 * 1024,
  maxServerBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024, maxServerArtifacts: 1024,
}
const ID = /^artifact_[a-f0-9-]{36}$/
const METADATA_SUFFIX = '.meta.json'
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0
const failPath = (): never => { throw new UserError('ARTIFACT_PATH: private artifact storage path is unsafe') }
const failLimit = (): never => { throw new UserError('ARTIFACT_LIMIT: private artifact storage budget exceeded; retained files were not removed') }
const failDenied = (): never => { throw new UserError('ARTIFACT_DENIED: artifact is not available to this session') }

/** Cut only between UTF-8 codepoints; the byte budget includes all returned text. */
export function artifactTextPreview(text: string, maxBytes: number): string {
  const bytes=Buffer.from(text)
  if(bytes.length<=maxBytes)return text
  let end=maxBytes
  while(end>0 && (bytes[end]&0xc0)===0x80)end--
  return bytes.subarray(0,end).toString('utf8')
}

/** MIME signatures are a limited classification, never a promise that a file is safe to execute/render. */
function detectedType(data: Buffer, text: boolean): { type?: string; extension: string } {
  if (text) return { type: 'text/plain', extension: 'txt' }
  if (data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return {type:'image/png',extension:'png'}
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return {type:'image/jpeg',extension:'jpg'}
  if (data.subarray(0, 4).toString() === '%PDF') return {type:'application/pdf',extension:'pdf'}
  if (['GIF87a','GIF89a'].includes(data.subarray(0, 6).toString())) return {type:'image/gif',extension:'gif'}
  if (data.subarray(0,4).toString() === 'RIFF' && data.subarray(8,12).toString() === 'WEBP') return {type:'image/webp',extension:'webp'}
  if (data.subarray(0,4).toString() === 'RIFF' && data.subarray(8,12).toString() === 'WAVE') return {type:'audio/wav',extension:'wav'}
  return {extension:'bin'}
}

/**
 * Private retained MCP artifacts. Synchronous batch writes serialize quota checks
 * in this process; a no-follow exclusive lock refuses competing process writers.
 * Payload bytes are bounded separately from <=4KiB metadata and artifact count.
 * Existing locks, including stale ones, require explicit host recovery after
 * quiescing writers. No process automatically unlinks another writer's lock.
 * Legacy returned paths remain an OS-trust compatibility surface, not an ACL.
 */
export class McpArtifactStore {
  private readonly limits: McpArtifactLimits
  constructor(private readonly root: string, private readonly redact: (text:string)=>string, limits: Partial<McpArtifactLimits> = {}) {
    this.limits = {...DEFAULT_LIMITS,...limits}
    if (Object.values(this.limits).some(v=>!Number.isSafeInteger(v) || v < 1)) throw new UserError('ARTIFACT_LIMIT: storage limits must be positive integers')
  }

  writeBatch(server: string, inputs: ArtifactInput[], owner?: ArtifactOwner): StoredArtifact[] {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(server)) failPath()
    this.ensurePrivateDirectory(this.root)
    const root = fs.realpathSync(this.root)
    const lock = path.join(root, '.artifact.lock')
    const lockFd = this.acquireLock(root, lock)
    const created: string[] = []
    try {
      this.assertDescriptor(lockFd, root, lock)
      const dir=path.join(root,server)
      this.ensurePrivateDirectory(dir)
      const usage=this.usage(root, server)
      if (usage.serverCount + inputs.length > this.limits.maxServerArtifacts) failLimit()
      let callBytes=0
      const results: StoredArtifact[]=[]
      for (const input of inputs) {
        const data=this.decode(input)
        callBytes+=data.byteLength
        if (callBytes > this.limits.maxCallBytes || usage.serverBytes+callBytes > this.limits.maxServerBytes || usage.totalBytes+callBytes > this.limits.maxTotalBytes) failLimit()
        const detected=detectedType(data,input.text !== undefined)
        const id=`artifact_${randomUUID()}`
        const metadata: McpArtifact={
          id,bytes:data.byteLength,sha256:createHash('sha256').update(data).digest('hex'),
          declaredMimeType:this.redact(input.mimeType).slice(0,200),...(detected.type?{detectedMimeType:detected.type}:{}),
          verification:detected.type === input.mimeType.split(';')[0].trim().toLowerCase()?'signature':'unverified',
          createdAt:new Date().toISOString(),retention:'retained',referenceCount:1,scope:owner?'session':'unscoped',...(owner?{owner:{...owner}}:{}),
        }
        const file=path.join(dir,`${id}.${detected.extension}`),manifest=path.join(dir,`${id}${METADATA_SUFFIX}`)
        const metadataBytes=Buffer.from(JSON.stringify(metadata))
        if(metadataBytes.byteLength>4096) failLimit()
        this.writePrivate(root,file,data,created)
        this.writePrivate(root,manifest,metadataBytes,created)
        results.push({path:file,metadata})
      }
      return results
    } catch(error) {
      // Only this unreturned batch is rolled back. Retained/referenceable old artifacts are never deleted.
      for(const file of created.reverse()) { try { fs.unlinkSync(file) } catch { /* Preserve original error. */ } }
      throw error
    } finally {
      fs.closeSync(lockFd)
      try { fs.unlinkSync(lock) } catch { /* A failed cleanup is surfaced as busy on the next write. */ }
    }
  }

  read(server: string, id: string, owner: ArtifactOwner): Buffer {
    const {root,dir,metadata}=this.ownedArtifact(server,id,owner)
    if(metadata.retention!=='retained' || (metadata.referenceCount??1)<1)failDenied()
    return this.readPayload(root,dir,id,metadata)
  }

  view(server: string, id: string, owner: ArtifactOwner): ArtifactView {
    const {root,dir,metadata}=this.ownedArtifact(server,id,owner)
    if(metadata.retention!=='retained' || (metadata.referenceCount??1)<1)failDenied()
    const data=this.readPayload(root,dir,id,metadata)
    if(metadata.detectedMimeType!=='text/plain')return {server,id,metadata,truncated:false}
    const safe=this.redact(data.toString('utf8')),text=artifactTextPreview(safe,16_384)
    return {server,id,metadata,text,truncated:Buffer.byteLength(text)<Buffer.byteLength(safe)}
  }

  /** One owner holds one reference. Commit its release before deleting bytes.
   * Released metadata retains retry authorization across restart, bounded to
   * maxServerArtifacts per server. Older receipts expire as ARTIFACT_DENIED;
   * retained data and incomplete-cleanup receipts are never silently evicted. */
  release(server: string, id: string, owner: ArtifactOwner): ArtifactRelease {
    this.assertDirectory(this.root)
    const root=fs.realpathSync(this.root),lock=path.join(root,'.artifact.lock'),fd=this.acquireLock(root,lock)
    try {
      const {dir,metadata}=this.ownedArtifact(server,id,owner)
      if(metadata.retention!=='retained' && metadata.retention!=='released')failPath()
      if(metadata.retention==='retained') {
        if((metadata.referenceCount??1)!==1)throw new UserError('ARTIFACT_REFERENCED: artifact still has other retained references')
        this.readPayload(root,dir,id,metadata)
        this.replaceMetadata(root,dir,id,{...metadata,retention:'released',referenceCount:0,releasedAt:new Date().toISOString()})
      } else if(metadata.referenceCount!==0)failPath()
      // A previous crash may have committed the reference release but left bytes.
      for(const name of this.payloadNames(dir,id)) {
        const file=path.join(dir,name),stat=fs.lstatSync(file)
        if(!stat.isFile() || stat.isSymbolicLink())failPath()
        this.assertDirectory(this.root);this.assertDirectory(dir)
        try {fs.unlinkSync(file)} catch {throw new UserError('ARTIFACT_CLEANUP: reference released; retry cleanup using the same owner')}
      }
      this.pruneReleased(root,dir,id)
      return {server,id,status:'released'}
    } finally {fs.closeSync(fd);try{fs.unlinkSync(lock)}catch{/* Refuse future writes if lock cleanup failed. */}}
  }

  private ownedArtifact(server: string,id: string,owner: ArtifactOwner): {root:string;dir:string;metadata:McpArtifact} {
    if(!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(server) || !ID.test(id)) failPath()
    if(!owner || typeof owner.sessionId!=='string' || !owner.sessionId)failDenied()
    this.assertDirectory(this.root)
    const root=fs.realpathSync(this.root),dir=path.join(root,server)
    if(!fs.existsSync(dir))failDenied()
    this.assertDirectory(dir)
    const manifest=path.join(dir,`${id}${METADATA_SUFFIX}`)
    if(!fs.existsSync(manifest))failDenied()
    let metadata: McpArtifact
    try {
      const value: unknown = JSON.parse(this.readPrivate(root,manifest,4096).toString('utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) failPath()
      metadata = value as McpArtifact
    } catch { return failPath() }
    if(metadata.id!==id || metadata.scope!=='session' || metadata.owner?.sessionId!==owner.sessionId || metadata.owner.ticketId!==owner.ticketId) {
      failDenied()
    }
    return {root,dir,metadata}
  }

  private payloadNames(dir: string,id: string): string[] {
    return fs.readdirSync(dir).filter(name=>name.startsWith(`${id}.`) && !name.endsWith(METADATA_SUFFIX))
  }

  private readPayload(root:string,dir:string,id:string,metadata:McpArtifact): Buffer {
    const files=this.payloadNames(dir,id)
    if(files.length!==1) failPath()
    const data=this.readPrivate(root,path.join(dir,files[0]),this.limits.maxArtifactBytes)
    if(data.byteLength!==metadata.bytes || createHash('sha256').update(data).digest('hex')!==metadata.sha256) failPath()
    return data
  }

  private replaceMetadata(root:string,dir:string,id:string,metadata:McpArtifact):void {
    const target=path.join(dir,`${id}${METADATA_SUFFIX}`),temporary=path.join(dir,`${id}.${randomUUID()}.pending`),created:string[]=[]
    const body=Buffer.from(JSON.stringify(metadata))
    if(body.byteLength>4096)failLimit()
    try {
      this.writePrivate(root,temporary,body,created)
      this.assertDirectory(this.root);this.assertDirectory(dir)
      fs.renameSync(temporary,target)
    } finally {if(fs.existsSync(temporary))fs.unlinkSync(temporary)}
  }

  private pruneReleased(root:string,dir:string,currentId:string):void {
    const candidates:Array<{id:string;file:string;releasedAt:string}>=[]
    for(const name of fs.readdirSync(dir).filter(name=>name.endsWith(METADATA_SUFFIX))) {
      const file=path.join(dir,name)
      let metadata:McpArtifact
      try {
        const value:unknown=JSON.parse(this.readPrivate(root,file,4096).toString('utf8'))
        if(!value || typeof value!=='object' || Array.isArray(value))failPath()
        metadata=value as McpArtifact
      } catch {return failPath()}
      if(metadata.retention==='released' && metadata.referenceCount===0 && ID.test(metadata.id)
        && name===`${metadata.id}${METADATA_SUFFIX}` && this.payloadNames(dir,metadata.id).length===0) {
        candidates.push({id:metadata.id,file,releasedAt:metadata.releasedAt??''})
      }
    }
    candidates.sort((a,b)=>a.id===currentId?1:b.id===currentId?-1:a.releasedAt.localeCompare(b.releasedAt)||a.id.localeCompare(b.id))
    for(const old of candidates.slice(0,Math.max(0,candidates.length-this.limits.maxServerArtifacts))) {
      this.assertDirectory(this.root);this.assertDirectory(dir);fs.unlinkSync(old.file)
    }
  }

  private acquireLock(root: string, lock: string): number {
    let fd: number
    try {
      fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        // Never reclaim by pathname: another recovery process may have replaced
        // a stale lock with its active lock after we inspected the old one.
        // Host recovery must quiesce writers and inspect/remove the lock explicitly.
        throw new UserError('ARTIFACT_BUSY: artifact writer lock exists; explicit host recovery is required; retained files were not changed')
      }
      throw error
    }
    try {
      this.assertDescriptor(fd, root, lock)
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: randomUUID() }))
      return fd
    } catch (error) {
      fs.closeSync(fd)
      try { fs.unlinkSync(lock) } catch { /* Preserve failure. */ }
      throw error
    }
  }

  private decode(input: ArtifactInput): Buffer {
    if(input.text!==undefined) {
      if(Buffer.byteLength(input.text)>this.limits.maxArtifactBytes) failLimit()
      const safe=this.redact(input.text)
      if(Buffer.byteLength(safe)>this.limits.maxArtifactBytes) failLimit()
      return Buffer.from(safe,'utf8')
    }
    const encoded=input.base64??''
    if(encoded.length>4*Math.ceil(this.limits.maxArtifactBytes/3) || !this.validBase64(encoded)) {
      throw new UserError('ARTIFACT_LIMIT: invalid or oversized base64 artifact')
    }
    const data=Buffer.from(encoded,'base64')
    if(data.byteLength>this.limits.maxArtifactBytes || data.toString('base64') !== encoded) failLimit()
    return data
  }

  private validBase64(encoded: string): boolean {
    if (encoded.length % 4 !== 0) return false
    let padding = 0
    for (let index = 0; index < encoded.length; index++) {
      const code = encoded.charCodeAt(index)
      if (code === 61) {
        if (++padding > 2 || index < encoded.length - 2) return false
      } else if (padding || !((code >= 65 && code <= 90) || (code >= 97 && code <= 122)
        || (code >= 48 && code <= 57) || code === 43 || code === 47)) return false
    }
    return true
  }

  private ensurePrivateDirectory(dir:string):void {
    try { fs.mkdirSync(dir,{recursive:true,mode:0o700}) } catch { failPath() }
    this.assertDirectory(dir)
    fs.chmodSync(dir,0o700)
  }
  private assertDirectory(dir:string):void {
    const stat=fs.lstatSync(dir)
    if(!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid!==process.getuid())) failPath()
  }
  private assertDescriptor(fd:number,root:string,file:string):void {
    const target=fs.realpathSync(file)
    if(!target.startsWith(`${root}${path.sep}`)) failPath()
    const opened=fs.fstatSync(fd),resolved=fs.lstatSync(target)
    if(!opened.isFile() || resolved.isSymbolicLink() || opened.dev!==resolved.dev || opened.ino!==resolved.ino) failPath()
  }
  private writePrivate(root:string,file:string,data:Buffer,created:string[]):void {
    const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|NO_FOLLOW,0o600)
    created.push(file)
    try { this.assertDescriptor(fd,root,file);fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,data) } finally { fs.closeSync(fd) }
  }
  private readPrivate(root: string, file: string, maxBytes: number): Buffer {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW)
    try {
      this.assertDescriptor(fd, root, file)
      if (fs.fstatSync(fd).size > maxBytes) failLimit()
      const chunks: Buffer[] = []
      let total = 0
      for (;;) {
        // A regular file can grow after fstat. Never use readFileSync(fd), which
        // can allocate/read the newly grown size without honoring our cap.
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1))
        const count = fs.readSync(fd, chunk, 0, chunk.length, null)
        if (count === 0) return Buffer.concat(chunks, total)
        total += count
        if (total > maxBytes) failLimit()
        chunks.push(chunk.subarray(0, count))
      }
    } finally { fs.closeSync(fd) }
  }
  private usage(root:string,server:string):{serverBytes:number;totalBytes:number;serverCount:number} {
    let serverBytes=0,totalBytes=0,serverCount=0
    for(const name of fs.readdirSync(root)) {
      if(name==='.artifact.lock')continue
      const dir=path.join(root,name),entry=fs.lstatSync(dir)
      if(entry.isSymbolicLink())failPath()
      if(!entry.isDirectory())continue
      for(const file of fs.readdirSync(dir)) {
        const stat=fs.lstatSync(path.join(dir,file))
        if(!stat.isFile() || stat.isSymbolicLink())failPath()
        if(file.endsWith(METADATA_SUFFIX)) { if(stat.size>4096)failLimit();continue }
        totalBytes+=stat.size
        if(name===server){serverBytes+=stat.size;serverCount++}
      }
    }
    return {serverBytes,totalBytes,serverCount}
  }
}
