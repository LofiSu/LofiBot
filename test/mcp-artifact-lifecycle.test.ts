import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterEach,expect,it,vi} from 'vitest'
import {McpToolSource} from '../src/harness/mcp.ts'
import {McpArtifactStore} from '../src/harness/mcp-artifacts.ts'
const owner={sessionId:'owner-session',ticketId:'owner-ticket'}
const homes:string[]=[],sources:McpToolSource[]=[]
afterEach(async()=>{vi.restoreAllMocks();await Promise.all(sources.splice(0).map(s=>s.close()));for(const h of homes.splice(0))fs.rmSync(h,{recursive:true,force:true})})
function fixture(limits:Record<string,number>={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-artifact-lifecycle-'));homes.push(root)
 const source=new McpToolSource([{name:'fixture',command:process.execPath,args:[fileURLToPath(new URL('./fixtures/artifact-mcp-server.mjs',import.meta.url))],env:{},timeoutMs:5000}],{log:()=>{},metrics:{increment(){}},redact:s=>s.replaceAll('TOKEN_ARTIFACT_SENTINEL','[redacted]'),spill:{put:()=> 'spill'},workspaceDir:root,artifactLimits:limits});sources.push(source)
 return {root,source,store:new McpArtifactStore(root,x=>x,limits)}
}
async function owned(source:McpToolSource,args:Record<string,unknown>={mode:'text'}){return await source.invoke('mcp__fixture__artifact',args,undefined,owner) as {text:string;paths?:string[];artifacts:Array<{server:string;id:string;referenceCount:number;preview?:string}>}}
function payload(root:string,id:string){return path.join(root,'fixture',fs.readdirSync(path.join(root,'fixture')).find(n=>n.startsWith(id+'.')&&!n.endsWith('.meta.json'))!)}
it('returns owned artifact references and bounded previews, never private paths',async()=>{
 const {source}=fixture();const out=await owned(source,{mode:'text',text:'你'.repeat(20_000)})
 expect(out.paths).toBeUndefined();expect(out.artifacts[0]).toMatchObject({server:'fixture',referenceCount:1})
 expect(Buffer.byteLength(out.artifacts[0].preview!)).toBeLessThanOrEqual(4096)
 expect(out.artifacts[0].preview).not.toContain('�')
 const view=source.readArtifact('fixture',out.artifacts[0].id,owner) as unknown as {text:string;truncated:boolean;metadata:unknown}
 expect(Buffer.byteLength(view.text)).toBeLessThanOrEqual(16_384);expect(view.truncated).toBe(true)
 expect(view.text).not.toContain('�');expect(view).not.toHaveProperty('paths');expect(view).not.toHaveProperty('path')
})
it('returns metadata only for binary controlled reads',async()=>{
 const {source}=fixture();const out=await owned(source,{bytes:32})
 const view=source.readArtifact('fixture',out.artifacts[0].id,owner)
 expect(Buffer.isBuffer(view)).toBe(false);expect(view).toMatchObject({server:'fixture',id:out.artifacts[0].id,metadata:{bytes:32},truncated:false})
 expect(view).not.toHaveProperty('text');expect(view).not.toHaveProperty('base64');expect(view).not.toHaveProperty('path')
})
it('releases the sole owner reference, preserves other retained artifacts, and frees byte quota',async()=>{
 const {source,root}=fixture({maxServerBytes:16});const a=await owned(source,{bytes:8}),b=await owned(source,{bytes:8})
 await expect(owned(source,{bytes:1})).rejects.toThrow(/ARTIFACT_LIMIT/)
 expect(source.releaseArtifact('fixture',a.artifacts[0].id,owner)).toEqual({server:'fixture',id:a.artifacts[0].id,status:'released'})
 expect(()=>source.readArtifact('fixture',a.artifacts[0].id,owner)).toThrow(/ARTIFACT_DENIED/)
 expect(fs.existsSync(payload(root,b.artifacts[0].id))).toBe(true)
 expect((await owned(source,{bytes:8})).artifacts).toHaveLength(1)
})
it('release is owner-checked and idempotent across restart without exposing foreign or absent IDs',async()=>{
 const {source,root}=fixture();const out=await owned(source)
 const missing='artifact_00000000-0000-0000-0000-000000000000'
 const denial=(fn:()=>unknown)=>{try{fn();return ''}catch(e){return (e as Error).message}}
 expect(denial(()=>source.releaseArtifact('fixture',out.artifacts[0].id,{...owner,sessionId:'foreign'}))).toBe(denial(()=>source.releaseArtifact('fixture',missing,{...owner,sessionId:'foreign'})))
 source.releaseArtifact('fixture',out.artifacts[0].id,owner);await source.close()
 const reopened=new McpArtifactStore(root,x=>x)
 expect(reopened.release('fixture',out.artifacts[0].id,owner)).toMatchObject({status:'released'})
 expect(()=>reopened.release('fixture',out.artifacts[0].id,{...owner,ticketId:'foreign'})).toThrow(/ARTIFACT_DENIED/)
})
it('supports scoped legacy retained metadata with one implicit owner reference',async()=>{
 const {source,root,store}=fixture();const out=await owned(source)
 const file=path.join(root,'fixture',`${out.artifacts[0].id}.meta.json`),meta=JSON.parse(fs.readFileSync(file,'utf8'))
 delete meta.referenceCount;fs.writeFileSync(file,JSON.stringify(meta))
 expect(store.read('fixture',out.artifacts[0].id,owner).toString()).toBe('[redacted]')
 expect(store.release('fixture',out.artifacts[0].id,owner)).toMatchObject({status:'released'})
})
it('never releases an artifact that declares additional retained references',async()=>{
 const {source,root}=fixture();const out=await owned(source),id=out.artifacts[0].id
 const manifest=path.join(root,'fixture',`${id}.meta.json`),meta=JSON.parse(fs.readFileSync(manifest,'utf8'))
 fs.writeFileSync(manifest,JSON.stringify({...meta,referenceCount:2}))
 expect(()=>source.releaseArtifact('fixture',id,owner)).toThrow(/ARTIFACT_REFERENCED/)
 expect(fs.existsSync(payload(root,id))).toBe(true)
})
it('does not release through a symlink or while another writer holds its lock',async()=>{
 const {source,root}=fixture();const out=await owned(source),id=out.artifacts[0].id,file=payload(root,id)
 const lock=path.join(root,'.artifact.lock');fs.writeFileSync(lock,'active')
 expect(()=>source.releaseArtifact('fixture',id,owner)).toThrow(/ARTIFACT_BUSY/);expect(fs.existsSync(file)).toBe(true);fs.unlinkSync(lock)
 fs.renameSync(path.join(root,'fixture'),path.join(root,'moved'));fs.symlinkSync(path.join(root,'moved'),path.join(root,'fixture'))
 expect(()=>source.releaseArtifact('fixture',id,owner)).toThrow(/ARTIFACT_PATH/)
 expect(fs.readFileSync(path.join(root,'moved',path.basename(file)),'utf8')).toBe('[redacted]')
})
it('a failed metadata commit keeps the retained payload and retry completes an interrupted cleanup',async()=>{
 const {source,root}=fixture();const out=await owned(source),id=out.artifacts[0].id,file=payload(root,id)
 const rename=vi.spyOn(fs,'renameSync').mockImplementation(()=>{throw new Error('injected metadata failure')})
 expect(()=>source.releaseArtifact('fixture',id,owner)).toThrow();rename.mockRestore()
 expect(fs.existsSync(file)).toBe(true);expect(source.readArtifact('fixture',id,owner)).toMatchObject({text:'[redacted]'})
 const originalUnlink=fs.unlinkSync,unlink=vi.spyOn(fs,'unlinkSync').mockImplementation(((p:fs.PathLike)=>{if(path.basename(String(p))===path.basename(file))throw new Error('injected cleanup failure');return originalUnlink(p)}) as typeof fs.unlinkSync)
 expect(()=>source.releaseArtifact('fixture',id,owner)).toThrow(/ARTIFACT_CLEANUP/);unlink.mockRestore()
 expect(()=>source.readArtifact('fixture',id,owner)).toThrow(/ARTIFACT_DENIED/)
 expect(source.releaseArtifact('fixture',id,owner)).toMatchObject({status:'released'});expect(fs.existsSync(file)).toBe(false)
})
it('keeps ownerless host results unscoped and backward-compatible',async()=>{
 const {source}=fixture();const out=await source.invoke('mcp__fixture__artifact',{mode:'text'}) as {paths:string[];artifacts:Array<{id:string;scope:string}>}
 expect(fs.readFileSync(out.paths[0],'utf8')).toBe('[redacted]');expect(out.artifacts[0].scope).toBe('unscoped')
 expect(()=>source.releaseArtifact('fixture',out.artifacts[0].id,owner)).toThrow(/ARTIFACT_DENIED/)
})
it('expires only old released receipts in a bounded retry window without deleting retained data',async()=>{
 const {root,store}=fixture({maxServerArtifacts:2})
 const a=store.writeBatch('fixture',[{text:'a',mimeType:'text/plain'}],owner)[0]
 const kept=store.writeBatch('fixture',[{text:'kept',mimeType:'text/plain'}],owner)[0]
 const clock=vi.spyOn(Date.prototype,'toISOString').mockReturnValueOnce('2000-01-01T00:00:00.000Z')
 store.release('fixture',a.metadata.id,owner);clock.mockRestore()
 const b=store.writeBatch('fixture',[{text:'b',mimeType:'text/plain'}],owner)[0];store.release('fixture',b.metadata.id,owner)
 expect(new McpArtifactStore(root,x=>x,{maxServerArtifacts:2}).release('fixture',a.metadata.id,owner)).toMatchObject({status:'released'})
 const c=store.writeBatch('fixture',[{text:'c',mimeType:'text/plain'}],owner)[0];store.release('fixture',c.metadata.id,owner)
 expect(()=>store.release('fixture',a.metadata.id,owner)).toThrow(/ARTIFACT_DENIED/)
 expect(store.read('fixture',kept.metadata.id,owner).toString()).toBe('kept')
 expect(fs.readdirSync(path.join(root,'fixture')).filter(n=>n.endsWith('.meta.json'))).toHaveLength(3)
})
