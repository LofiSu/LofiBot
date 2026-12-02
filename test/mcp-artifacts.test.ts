import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { McpToolSource, type McpToolSourceDeps } from '../src/harness/mcp.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { Store } from '../src/store/sqlite.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { RolePorts, EnvPort } from '../src/shared/ports.ts'
const homes:string[]=[]
const sources:McpToolSource[]=[]
afterEach(async()=>{vi.restoreAllMocks();await Promise.all(sources.splice(0).map(s=>s.close()));for(const home of homes.splice(0))fs.rmSync(home,{recursive:true,force:true})})
const serverPath=fileURLToPath(new URL('./fixtures/artifact-mcp-server.mjs',import.meta.url))
function home(){const d=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-artifact-'));homes.push(d);return d}
function source(workspaceDir=path.join(home(),'workspace'),artifactLimits:Record<string,number>={}){
 const s=new McpToolSource([{name:'fixture',command:process.execPath,args:[serverPath],env:{},timeoutMs:5000}],{
  log:()=>{},metrics:{increment:()=>{}},redact:s=>s.replaceAll('TOKEN_ARTIFACT_SENTINEL','[redacted]'),spill:{put:()=> 'spill'},workspaceDir,artifactLimits,
 } as McpToolSourceDeps);sources.push(s);return s
}
type ArtifactResult={paths:string[];artifacts:Array<{id:string;bytes:number;sha256:string;declaredMimeType:string;detectedMimeType?:string;verification:string;retention:string}>}
const ownedPath=(s:McpToolSource,result:ArtifactResult)=>path.join(s['deps'].workspaceDir,'fixture',fs.readdirSync(path.join(s['deps'].workspaceDir,'fixture')).find(name=>name.startsWith(result.artifacts[0].id+'.')&&!name.endsWith('.meta.json'))!)
const invoke=(s:McpToolSource,args:Record<string,unknown>)=>s.invoke('mcp__fixture__artifact',args) as Promise<ArtifactResult>
it('redacts text resources before private disk storage and returns stable artifact metadata',async()=>{
 const s=source();const result=await invoke(s,{mode:'text'})
 expect(fs.readFileSync(result.paths[0],'utf8')).toBe('[redacted]')
 expect(fs.statSync(result.paths[0]).mode&0o777).toBe(0o600)
 expect(fs.statSync(path.dirname(result.paths[0])).mode&0o777).toBe(0o700)
 expect(result.artifacts[0]).toMatchObject({id:expect.stringMatching(/^artifact_/),bytes:10,sha256:expect.stringMatching(/^[a-f0-9]{64}$/),retention:'retained'})
})
it('refuses preexisting server-directory symlinks without writing outside the workspace',async()=>{
 const root=home(),workspace=path.join(root,'workspace'),outside=path.join(root,'outside');fs.mkdirSync(workspace);fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(workspace,'fixture'))
 await expect(invoke(source(workspace),{mode:'text'})).rejects.toThrow(/ARTIFACT_PATH/)
 expect(fs.readdirSync(outside)).toEqual([])
})
it('refuses a symlink as the artifact workspace root',async()=>{
 const root=home(),workspace=path.join(root,'workspace'),outside=path.join(root,'outside');fs.mkdirSync(outside);fs.symlinkSync(outside,workspace)
 await expect(invoke(source(workspace),{mode:'text'})).rejects.toThrow(/ARTIFACT_PATH/);expect(fs.readdirSync(outside)).toEqual([])
})
it('rejects encoded binary before decoding beyond a per-artifact limit',async()=>{
 const s=source(undefined,{maxArtifactBytes:16});await expect(invoke(s,{bytes:32})).rejects.toThrow(/ARTIFACT_LIMIT/)
})
it('enforces a per-call aggregate budget and rolls back earlier unpublished files',async()=>{
 const root=path.join(home(),'workspace'),s=source(root,{maxCallBytes:12,maxArtifactBytes:10})
 await expect(invoke(s,{bytes:8,count:2})).rejects.toThrow(/ARTIFACT_LIMIT/)
 expect(fs.readdirSync(path.join(root,'fixture'))).toEqual([])
})
it('keeps retained artifacts across close and rejects cumulative server quota after restart',async()=>{
 const root=path.join(home(),'workspace'),limits={maxServerBytes:12,maxArtifactBytes:10}
 const first=source(root,limits),result=await invoke(first,{bytes:8});await first.close()
 expect(fs.readFileSync(result.paths[0]).byteLength).toBe(8)
 await expect(invoke(source(root,limits),{bytes:8})).rejects.toThrow(/ARTIFACT_LIMIT/)
 expect(fs.readFileSync(result.paths[0]).byteLength).toBe(8)
})
it('does not trust the declared PNG MIME for non-PNG bytes',async()=>{
 const result=await invoke(source(),{bytes:8})
 expect(result.artifacts[0]).toMatchObject({declaredMimeType:'image/png',verification:'unverified'})
 expect(path.extname(result.paths[0])).toBe('.bin')
})
it('cleans a partial response when a later block exceeds its budget',async()=>{
 const root=path.join(home(),'workspace'),s=source(root,{maxArtifactBytes:16})
 await expect(invoke(s,{mode:'mixed',bytes:32})).rejects.toThrow(/ARTIFACT_LIMIT/)
 expect(fs.readdirSync(path.join(root,'fixture'))).toEqual([])
})
it('binds metadata and controlled reads to host owner identity',async()=>{
 const s=source(),owner={sessionId:'worker-owner',ticketId:'ticket-owner'}
 const result=await s.invoke('mcp__fixture__artifact',{mode:'text'},undefined,owner) as ArtifactResult
 expect(s.readArtifact('fixture',result.artifacts[0].id,owner).text).toBe('[redacted]')
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,{sessionId:'worker-attacker',ticketId:'ticket-owner'})).toThrow(/ARTIFACT_DENIED/)
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,{sessionId:'worker-owner',ticketId:'ticket-attacker'})).toThrow(/ARTIFACT_DENIED/)
})
it('does not grant unscoped compatibility artifacts to arbitrary controlled readers',async()=>{
 const s=source(),result=await invoke(s,{mode:'text'})
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,{sessionId:'worker-owner'})).toThrow(/ARTIFACT_DENIED/)
})
it('classifies local artifact processing failure as unknown without retrying the external operation',async()=>{
 const s=source(undefined,{maxArtifactBytes:16})
 await expect(invoke(s,{bytes:32})).rejects.toMatchObject({code:'OUTCOME_UNKNOWN',status:'unknown',retryable:false})
})
it('requires explicit host recovery for an existing stale lock without deleting it',async()=>{
 const root=path.join(home(),'workspace');fs.mkdirSync(root,{mode:0o700});const lock=path.join(root,'.artifact.lock')
 const value=JSON.stringify({pid:2147483647,token:'old-crashed-writer'});fs.writeFileSync(lock,value,{mode:0o600})
 await expect(invoke(source(root),{mode:'text'})).rejects.toThrow(/ARTIFACT_BUSY.*explicit host recovery/)
 expect(fs.readFileSync(lock,'utf8')).toBe(value)
 expect(fs.readdirSync(root)).toEqual(['.artifact.lock'])
})
it('refuses a live writer lock rather than racing its quota accounting',async()=>{
 const root=path.join(home(),'workspace');fs.mkdirSync(root,{mode:0o700});fs.writeFileSync(path.join(root,'.artifact.lock'),JSON.stringify({pid:process.pid,token:'active-writer'}),{mode:0o600})
 await expect(invoke(source(root),{mode:'text'})).rejects.toThrow(/ARTIFACT_BUSY/)
 expect(JSON.parse(fs.readFileSync(path.join(root,'.artifact.lock'),'utf8')).token).toBe('active-writer')
})
it('preserves a recognized PNG signature without claiming arbitrary payloads are safe',async()=>{
 const server=fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs',import.meta.url)),workspaceDir=path.join(home(),'workspace')
 const s=new McpToolSource([{name:'fake',command:process.execPath,args:[server],env:{},timeoutMs:5000}],{log:()=>{},metrics:{increment:()=>{}},redact:s=>s,spill:{put:()=> 'spill'},workspaceDir});sources.push(s)
 const result=await s.invoke('mcp__fake__image',{}) as ArtifactResult
 expect(path.extname(result.paths[0])).toBe('.png');expect(result.artifacts[0]).toMatchObject({declaredMimeType:'image/png',detectedMimeType:'image/png',verification:'signature'})
})
it('enforces a root-wide payload quota across different servers',async()=>{
 const workspaceDir=path.join(home(),'workspace'),s=source(workspaceDir,{maxTotalBytes:12,maxArtifactBytes:10})
 await invoke(s,{bytes:8})
 const other=new McpToolSource([{name:'second',command:process.execPath,args:[serverPath],env:{},timeoutMs:5000}],{log:()=>{},metrics:{increment:()=>{}},redact:s=>s,spill:{put:()=> 'spill'},workspaceDir,artifactLimits:{maxTotalBytes:12,maxArtifactBytes:10}});sources.push(other)
 await expect(other.invoke('mcp__second__artifact',{bytes:8})).rejects.toThrow(/ARTIFACT_LIMIT/)
})
it('bounds metadata count even when artifacts have empty payloads',async()=>{
 const s=source(undefined,{maxServerArtifacts:1});await invoke(s,{bytes:0})
 await expect(invoke(s,{bytes:0})).rejects.toThrow(/ARTIFACT_LIMIT/)
})
it('validates decoded length when base64 fits its rounded encoded limit',async()=>{
 const s=source(undefined,{maxArtifactBytes:16})
 await expect(invoke(s,{bytes:17})).rejects.toThrow(/ARTIFACT_LIMIT/)
})
it('rejects a root symlink introduced before an owner-authorized read',async()=>{
 const base=home(),root=path.join(base,'workspace'),s=source(root),owner={sessionId:'worker-owner'}
 const result=await s.invoke('mcp__fixture__artifact',{mode:'text'},undefined,owner) as ArtifactResult
 const moved=path.join(base,'moved');fs.renameSync(root,moved);fs.symlinkSync(moved,root)
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,owner)).toThrow(/ARTIFACT_PATH/)
})
it('accepts a normal one MiB binary artifact within its configured budgets',async()=>{
 const result=await invoke(source(),{bytes:1024*1024})
 expect(result.artifacts[0].bytes).toBe(1024*1024);expect(fs.statSync(result.paths[0]).size).toBe(1024*1024)
})
it('rejects corrupt artifact metadata with a controlled path error',async()=>{
 const s=source(),owner={sessionId:'worker-owner'}
 const result=await s.invoke('mcp__fixture__artifact',{mode:'text'},undefined,owner) as ArtifactResult
 fs.writeFileSync(path.join(path.dirname(ownedPath(s,result)),`${result.artifacts[0].id}.meta.json`),'null')
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,owner)).toThrow(/ARTIFACT_PATH/)
})
it('checks content integrity before returning an owner-authorized artifact',async()=>{
 const s=source(),owner={sessionId:'worker-owner'}
 const result=await s.invoke('mcp__fixture__artifact',{mode:'text'},undefined,owner) as ArtifactResult
 fs.writeFileSync(ownedPath(s,result),'tampered')
 expect(()=>s.readArtifact('fixture',result.artifacts[0].id,owner)).toThrow(/ARTIFACT_PATH/)
})
it('checks the opened descriptor before writing payload when a directory changes during open',async()=>{
 const base=home(),workspace=path.join(base,'workspace'),outside=path.join(base,'outside');fs.mkdirSync(outside);fs.mkdirSync(workspace)
 const root=fs.realpathSync(workspace),s=source(root),original=fs.openSync;let swapped=false
 const spy=vi.spyOn(fs,'openSync').mockImplementation(((file:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode)=>{
  if(!swapped && typeof file==='string' && file.startsWith(path.join(root,'fixture')) && file.endsWith('.txt')) {
   swapped=true;fs.renameSync(path.join(root,'fixture'),path.join(root,'previous-fixture'));fs.symlinkSync(outside,path.join(root,'fixture'))
  }
  return original(file,flags,mode)
 }) as typeof fs.openSync)
 try{await expect(invoke(s,{mode:'text'})).rejects.toThrow(/ARTIFACT_PATH/)}finally{spy.mockRestore()}
 expect(swapped).toBe(true);expect(fs.readdirSync(outside)).toEqual([])
})
it('redacts untrusted MIME metadata before writing its sidecar or returning it',async()=>{
 const s=source(),result=await invoke(s,{bytes:8,mimeType:'TOKEN_ARTIFACT_SENTINEL'})
 const manifest=path.join(path.dirname(result.paths[0]),`${result.artifacts[0].id}.meta.json`)
 expect(fs.readFileSync(manifest,'utf8')).not.toContain('TOKEN_ARTIFACT_SENTINEL')
 expect(JSON.stringify(result)).not.toContain('TOKEN_ARTIFACT_SENTINEL')
})
it('accepts a valid artifact at the default four MiB limit',async()=>{
 const result=await invoke(source(),{bytes:4*1024*1024})
 expect(result.artifacts[0].bytes).toBe(4*1024*1024)
 expect(fs.statSync(result.paths[0]).size).toBe(4*1024*1024)
})
it('does not read beyond max bytes plus one if a file grows after its size check',async()=>{
 const s=source(undefined,{maxArtifactBytes:16}),owner={sessionId:'growth-owner'}
 const result=await s.invoke('mcp__fixture__artifact',{bytes:8},undefined,owner) as ArtifactResult
 const target=fs.statSync(ownedPath(s,result)),originalStat=fs.fstatSync,originalRead=fs.readFileSync,originalReadSync=fs.readSync
 let targetStats=0,unboundedBytesRead=0,boundedBytesRead=0
 const statSpy=vi.spyOn(fs,'fstatSync').mockImplementation(((fd:number,...args:unknown[])=>{
  const stat=Reflect.apply(originalStat,fs,[fd,...args]) as fs.Stats
  if(stat.ino===target.ino && stat.dev===target.dev && ++targetStats===2)fs.appendFileSync(ownedPath(s,result),Buffer.alloc(1024*1024))
  return stat
 }) as typeof fs.fstatSync)
 const readSpy=vi.spyOn(fs,'readFileSync').mockImplementation(((file:fs.PathOrFileDescriptor,...args:unknown[])=>{
  const value=Reflect.apply(originalRead,fs,[file,...args]) as Buffer|string
  if(typeof file==='number' && originalStat(file).ino===target.ino)unboundedBytesRead=Buffer.byteLength(value)
  return value
 }) as typeof fs.readFileSync)
 const boundedSpy=vi.spyOn(fs,'readSync').mockImplementation(((fd:number,...args:unknown[])=>{
  const count=Reflect.apply(originalReadSync,fs,[fd,...args]) as number
  if(originalStat(fd).ino===target.ino)boundedBytesRead+=count
  return count
 }) as typeof fs.readSync)
 try{expect(()=>s.readArtifact('fixture',result.artifacts[0].id,owner)).toThrow(/ARTIFACT_LIMIT/)}finally{statSpy.mockRestore();readSpy.mockRestore();boundedSpy.mockRestore()}
 expect(targetStats).toBeGreaterThanOrEqual(2);expect(unboundedBytesRead+boundedBytesRead).toBeLessThanOrEqual(17)
})

it('propagates real registry caller ownership into MCP artifacts',async()=>{
 const s=source(),dir=home(),store=new Store(dir)
 const tools=new ToolRegistry({store,metrics:new Metrics(dir),mcp:s,ports:{} as RolePorts,env:{} as EnvPort,redact:x=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{}})
 const owner={sessionId:'worker-owner',ticketId:'ticket-owner'}
 try{
  const result=await tools.invoke({id:'registry-artifact',name:'mcp__fixture__artifact',args:{mode:'text'}},{...owner,role:'worker'}) as ArtifactResult
  expect(s.readArtifact('fixture',result.artifacts[0].id,owner).text).toBe('[redacted]')
  expect(()=>s.readArtifact('fixture',result.artifacts[0].id,{...owner,sessionId:'foreign'})).toThrow(/ARTIFACT_DENIED/)
 }finally{store.close()}
})
