import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionMemory } from '../src/memory/tools.ts'
import type { EmbeddingPort } from '../src/memory/embedding.ts'
import { AutoDream } from '../src/memory/auto-dream.ts'
import type { Model } from '../src/harness/model.ts'
import { Store } from '../src/store/sqlite.ts'

const cleanups: (()=>void)[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0))cleanup()})
const redact=(text:string)=>text.replaceAll('private-token','[redacted]')
const session={sessionId:'router:thread:heart',role:'router' as const}
function setup() {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'notes-hybrid-'))
 let store=new Store(home)
 cleanups.push(()=>{if(store.isOpen)store.close();fs.rmSync(home,{recursive:true,force:true})})
 const embed=vi.fn((text:string)=> /cardiac|心脏/.test(text)?[1,0]:[0,1])
 const provider:EmbeddingPort={id:'semantic-fixture-v1',embed}
 let memory=new SessionMemory(store,redact,{embedding:provider,embeddingFloor:0.9})
 return {home,get store(){return store},get memory(){return memory},provider,embed,
  reopen(){store.close();store=new Store(home);memory=new SessionMemory(store,redact,{embedding:provider,embeddingFloor:0.9})},
  write(text:string,target=session){memory.execute(target,{command:'create',path:'/memories/wiki/topic.md',file_text:text})},
 }
}
it('retrieves a vector-only note, persists a derived cache and never embeds other scopes',()=>{
 const s=setup();s.write('The cardiac clinic is on floor five. Evidence rows: 7')
 s.write('Other scope cardiac confidential',{...session,sessionId:'router:thread:other'})
 expect(s.memory.index(session,'心脏')).toContain('floor five')
 expect(s.memory.index(session,'心脏')).not.toContain('Other scope')
 expect(s.embed.mock.calls.some(([text])=>text.includes('Other scope'))).toBe(false)
 expect(s.store.listDocs('memory_note_vectors')).toHaveLength(1)
 s.reopen();s.embed.mockClear()
 expect(s.memory.index(session,'心脏')).toContain('Evidence rows: 7')
 expect(s.embed).toHaveBeenCalledTimes(1) // query only; persisted note vector reused
})
it('invalidates edited/deleted content and excludes unapproved drafts',()=>{
 const s=setup();s.write('The cardiac clinic is on floor five.')
 expect(s.memory.index(session,'心脏')).toContain('floor five')
 const draft=s.memory.beginDraft(session)
 draft.execute({command:'str_replace',path:'/memories/wiki/topic.md',old_str:'floor five',new_str:'floor nine'})
 const draftId=draft.save(false)!
 expect(s.memory.index(session,'心脏')).toContain('floor five')
 expect(s.memory.index(session,'心脏')).not.toContain('floor nine')
 s.memory.reviewDraft(session,draftId,'accept')
 s.embed.mockClear()
 expect(s.memory.index(session,'心脏')).toContain('floor nine')
 expect(s.embed.mock.calls.some(([text])=>text.includes('floor nine'))).toBe(true)
 expect(s.embed.mock.calls.some(([text])=>text.includes('floor five'))).toBe(false)
 expect(s.memory.index(session,'心脏')).not.toContain('floor five')
 s.memory.execute(session,{command:'delete',path:'/memories/wiki/topic.md'})
 s.embed.mockClear()
 expect(s.memory.index(session,'心脏')).toBeUndefined()
 expect(s.embed.mock.calls.some(([text])=>text.includes('/memories/wiki/topic.md'))).toBe(false)
})
it('rebuilds for another embedding identity and falls back to lexical on provider failure',()=>{
 const s=setup();s.write('The cardiac clinic is on floor five.')
 expect(s.memory.index(session,'心脏')).toContain('cardiac')
 const alternate=vi.fn((text:string)=> /cardiac|心脏/.test(text)?[0,1]:[1,0])
 const memory=new SessionMemory(s.store,redact,{embedding:{id:'semantic-fixture-v2',embed:alternate},embeddingFloor:0.9})
 expect(memory.index(session,'心脏')).toContain('cardiac')
 expect(alternate.mock.calls.some(([text])=>text.includes('cardiac'))).toBe(true)
 alternate.mockImplementation(()=>{throw Error('provider offline')})
 expect(memory.index(session,'cardiac clinic')).toContain('floor five')
 expect(memory.index(session,'心脏')).toBeUndefined()
})
it('makes AutoDream publication and corrections retrievable through the same hybrid path',async()=>{
 const s=setup();const id=session.sessionId;const now=1_000_000
 s.store.upsertSession({id,role:'router',status:'idle',heartbeat:new Date(0).toISOString(),createdAt:new Date(0).toISOString()})
 const append=(text:string)=>s.store.appendMessage(id,'user',JSON.stringify({role:'user',kind:'message',evidenceText:text}))
 let latest='The cardiac clinic is on floor five.'
 const complete=vi.fn<Model['complete']>(async request=>{
  const body=JSON.parse(request.messages.at(-1)!.content) as {evidence:{id:number}[]}
  return {text:JSON.stringify({page:latest,evidence_ids:[body.evidence[0]!.id]})}
 })
 const model:Model={name:'fixture',complete,classify:()=>({pass:false,strength:'explicit',reason:'fixture'})}
 append(latest)
 await new AutoDream(s.store,s.memory,()=>model,redact,()=>{}).tick(now)
 expect(s.memory.index(session,'心脏')).toContain('floor five')
 expect(s.store.listDocs('ltm')).toHaveLength(0) // no duplicated knowledge store
 latest='Correction: the cardiac clinic moved to floor nine.';append(latest)
 await new AutoDream(s.store,s.memory,()=>model,redact,()=>{}).tick(now+60_000)
 const recalled=s.memory.index(session,'心脏')
 expect(recalled).toContain('floor nine');expect(recalled).not.toContain('floor five')
 expect(s.memory.index({...session,sessionId:'router:thread:denied'},'心脏')).toBeUndefined()
 expect(complete).toHaveBeenCalledTimes(2)
})

it('reserves context space for a selected note when the curated index fills its allowance',()=>{
 const s=setup();s.write('The cardiac clinic is on floor five.')
 s.memory.execute(session,{command:'create',path:'/memories/MEMORY.md',file_text:Array.from({length:200},(_,i)=>`Navigation ${i}`).join('\n')})
 const startup=s.memory.index(session)
 expect(s.memory.index(session,'心脏')).toContain('floor five')
 expect(s.memory.index(session,'no-match')).toBe(startup)
})

it('restoring a published draft invalidates vectors and malformed vectors degrade to lexical',()=>{
 const s=setup();s.write('The cardiac clinic is on floor five.')
 const draft=s.memory.beginDraft(session)
 draft.execute({command:'str_replace',path:'/memories/wiki/topic.md',old_str:'floor five',new_str:'floor nine'})
 const id=draft.save(true)!
 expect(s.memory.index(session,'心脏')).toContain('floor nine')
 s.memory.reviewDraft(session,id,'restore')
 s.embed.mockClear()
 const restored=s.memory.index(session,'心脏')
 expect(restored).toContain('floor five')
 expect(restored).not.toContain('floor nine')
 expect(s.embed.mock.calls.some(([text])=>text.includes('floor five'))).toBe(true)
 expect(s.embed.mock.calls.some(([text])=>text.includes('floor nine'))).toBe(false)
 const invalid=new SessionMemory(s.store,redact,{embedding:{id:'invalid',embed:()=>[Number.NaN]}})
 expect(invalid.index(session,'cardiac')).toContain('floor five')
 expect(invalid.index(session,'心脏')).toBeUndefined()
})
