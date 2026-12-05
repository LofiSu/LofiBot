import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { ToolRegistry } from '../src/harness/tools.ts'
import { ToolExecutor } from '../src/harness/tools/executor.ts'
import { ToolBoundaryError } from '../src/harness/tools/errors.ts'
import { withToolEvents, type ToolProgressEvent } from '../src/harness/tool-events.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import { Store } from '../src/store/sqlite.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { RolePorts } from '../src/shared/ports.ts'
import { chatTurn } from '../src/cli/desktop-chat.ts'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
const cleanups:Array<()=>void|Promise<void>>=[]
afterEach(async()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0))await cleanup()})
function fixture(){const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-progress-execution-')),store=new Store(home),env=new LocalEnv(path.join(home,'workspaces'));cleanups.push(()=>{store.close();fs.rmSync(home,{recursive:true,force:true})});const tools=new ToolRegistry({store,env,ports:{} as RolePorts,metrics:new Metrics(home),redact:s=>s,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{}});return{store,tools,env}}
const scope={role:'worker' as const,sessionId:'worker_ticket_own',ticketId:'ticket_own',turnId:'turn_own'}
it('observes real registry file reads once and matches their durable execution identity',async()=>{
 const {store,tools,env}=fixture(),events:ToolProgressEvent[]=[]
 await env.writeFile(scope.sessionId,'private.txt','PRIVATE_RESULT_VALUE')
 await withToolEvents(e=>events.push(e),async()=>{expect(await tools.invoke({id:'read-one',name:'read_file',args:{path:'private.txt'}},scope)).toEqual({text:'PRIVATE_RESULT_VALUE'})})
 expect(events.map(e=>[e.phase,e.outcome,e.toolName,e.ticketId])).toEqual([['start','running','read_file','ticket_own'],['result','succeeded','read_file','ticket_own']])
 const receipt=store.listDocs<{executionId:string;outcome:string}>('tool_execution')[0]
 expect(events.every(e=>e.executionId===receipt.executionId)).toBe(true);expect(receipt.outcome).toBe('succeeded')
 expect(receipt).toMatchObject({processId:process.pid})
 expect(JSON.stringify(events)).not.toContain('PRIVATE_RESULT_VALUE');expect(JSON.stringify(events)).not.toContain('private.txt')
})
it.each([{code:0,status:'pending',expected:'approval_wait',phase:'hold'},{code:1,expected:'execution_failed',phase:'result'}])('uses actual executor outcome for hold and nonzero execution results: %j',async({code,status,expected,phase})=>{
 const {store}=fixture(),events:ToolProgressEvent[]=[]
 await withToolEvents(e=>events.push(e),()=>new ToolExecutor().execute({call:{id:'execute-one',name:'fixture',args:{}},resolve:async()=>({name:'fixture',description:'fixture',parameters:{type:'object'}}),authorize:()=>{},invoke:async()=>({code,status,secret:'PRIVATE_RESULT'}),scope,store}))
 expect(events.map(e=>[e.phase,e.outcome])).toEqual([['start','running'],[phase,expected]])
 expect(JSON.stringify(events)).not.toContain('PRIVATE_RESULT')
})
it('records a held reply as blocked without inventing an approval request',async()=>{
 const {store}=fixture(),events:ToolProgressEvent[]=[]
 await withToolEvents(e=>events.push(e),()=>new ToolExecutor().execute({
  call:{id:'held-reply',name:'reply_user',args:{}},
  resolve:async()=>({name:'reply_user',description:'fixture',parameters:{type:'object'}}),
  authorize:()=>{},invoke:async()=>({sent:false,held:true}),scope,store,
 }))
 expect(events.map(e=>[e.phase,e.outcome])).toEqual([['start','running'],['hold','blocked']])
 expect(store.listDocs<{outcome:string}>('tool_execution')[0]?.outcome).toBe('blocked')
})
it.each([{unknown:false,expected:'failed'},{unknown:true,expected:'unknown'}])('emits controlled failure outcomes without exception text: %j',async({unknown,expected})=>{
 const {store}=fixture(),events:ToolProgressEvent[]=[]
 await withToolEvents(e=>events.push(e),async()=>{await expect(new ToolExecutor().execute({call:{id:'failed-one',name:'fixture',args:{}},resolve:async()=>({name:'fixture',description:'fixture',parameters:{type:'object'}}),authorize:()=>{},invoke:async()=>{throw unknown?new ToolBoundaryError('OUTCOME_UNKNOWN','PRIVATE_EXCEPTION'):new Error('PRIVATE_EXCEPTION')},scope,store})).rejects.toThrow()})
 expect(events.map(e=>[e.phase,e.outcome])).toEqual([['start','running'],['result',expected]])
 expect(JSON.stringify(events)).not.toContain('PRIVATE_EXCEPTION')
})
it('connects actual tool execution to scoped desktop status metadata',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-progress-chat-real-')),runtime=Runtime.create({home,model:new MockModel(),env:{}})
 cleanups.push(async()=>{await runtime.finish();fs.rmSync(home,{recursive:true,force:true})})
 const frames:Array<{type:string;text:string;toolEvent?:ToolProgressEvent}>=[]
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  runtime.store.putDoc('ticket','ticket_own',{id:'ticket_own',originTriggerId:trigger.id,inputs:[],channels:[{source:'cli',thread:'desktop-test',address:{desktop:'1'}}]})
  await new LocalEnv(path.join(home,'workspaces')).writeFile(scope.sessionId,'private.txt','PRIVATE_RESULT_VALUE')
  await runtime['tools'].invoke({id:'read-real',name:'read_file',args:{path:'private.txt'}},scope)
  runtime.store.addReply({id:'reply-real',ticketId:'ticket_own',channel:'cli',purpose:'result',status:'sent',text:'Done',createdAt:new Date().toISOString()});runtime.store.markDesktopReplySent('reply-real','desktop-test');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Read a file',(type,text,_preview,_reply,toolEvent)=>{frames.push({type,text,...(toolEvent?{toolEvent}:{})})})
 expect(frames.filter(f=>f.toolEvent).map(f=>f.text)).toEqual(['read_file: started','read_file: completed'])
 expect(JSON.stringify(frames)).not.toContain('PRIVATE_RESULT_VALUE')
})
it('reports unknown rather than completed when receipt persistence fails after execution',async()=>{
 const {store}=fixture(),events:ToolProgressEvent[]=[];const original=store.putDoc.bind(store);let writes=0,effects=0
 vi.spyOn(store,'putDoc').mockImplementation((kind,id,value)=>{if(kind==='tool_execution'&&++writes===2)throw new Error('PRIVATE_DISK_FAILURE');return original(kind,id,value)})
 await withToolEvents(e=>events.push(e),async()=>{await expect(new ToolExecutor().execute({call:{id:'persist-failure',name:'fixture',args:{}},resolve:async()=>({name:'fixture',description:'fixture',parameters:{type:'object'}}),authorize:()=>{},invoke:async()=>{effects++;return{ok:true}},scope,store})).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})})
 expect(effects).toBe(1);expect(events.map(e=>[e.phase,e.outcome])).toEqual([['start','running'],['result','unknown']])
 expect(JSON.stringify(events)).not.toContain('PRIVATE_DISK_FAILURE')
})
it('does not emit a started event or perform I/O for rejected arguments or repeated host identities',async()=>{
 const {store,tools,env}=fixture(),events:ToolProgressEvent[]=[];await env.writeFile(scope.sessionId,'private.txt','fixture')
 const read=vi.spyOn(env,'readFile')
 await withToolEvents(e=>events.push(e),async()=>{
  await expect(tools.invoke({id:'bad-input',name:'read_file',args:{path:42}},scope)).rejects.toMatchObject({code:'INVALID_ARGUMENTS'})
  const call={id:'read-once',name:'read_file',args:{path:'private.txt'}}
  await tools.invoke(call,scope);await expect(tools.invoke(call,scope)).rejects.toMatchObject({code:'DUPLICATE_TOOL_CALL'})
 })
 expect(read).toHaveBeenCalledTimes(1);expect(events.map(e=>e.phase)).toEqual(['start','result']);expect(store.listDocs('tool_execution')).toHaveLength(1)
})
it('does not let a failing progress observer interrupt an actual file tool',async()=>{
 const {tools,env}=fixture();await env.writeFile(scope.sessionId,'private.txt','fixture')
 await expect(withToolEvents(()=>{throw new Error('PRIVATE_UI_FAILURE')},()=>tools.invoke({id:'observer-failure',name:'read_file',args:{path:'private.txt'}},scope))).resolves.toEqual({text:'fixture'})
})

it('projects a completed tool from a separate process without inventing a missed live start',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-progress-resident-')),runtime=Runtime.create({home,model:new MockModel(),env:{}})
 cleanups.push(async()=>{await runtime.finish();fs.rmSync(home,{recursive:true,force:true})})
 const frames:Array<{type:string;text:string;toolEvent?:ToolProgressEvent}>=[]
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  runtime.store.putDoc('ticket','ticket_own',{id:'ticket_own',originTriggerId:trigger.id,inputs:[],channels:[{source:'cli',thread:'desktop-test',address:{desktop:'1'}}]})
  execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',`
    import path from 'node:path'
    import {Store} from './src/store/sqlite.ts'
    import {LocalEnv} from './src/env/local-env.ts'
    import {ToolRegistry} from './src/harness/tools.ts'
    import {Metrics} from './src/metrics/metrics.ts'
    const home=process.argv[1],store=new Store(home),env=new LocalEnv(path.join(home,'workspaces'))
    try {
      const tools=new ToolRegistry({store,env,ports:{},metrics:new Metrics(home),redact:s=>s,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{}})
      await env.writeFile('worker_ticket_own','private.txt','PRIVATE_RESIDENT_RESULT')
      await tools.invoke({id:'resident-read',name:'read_file',args:{path:'private.txt'}},{role:'worker',sessionId:'worker_ticket_own',ticketId:'ticket_own',turnId:'resident-turn'})
    } finally {store.close()}
  `,home],{encoding:'utf8',timeout:15000,env:{...process.env,NODE_NO_WARNINGS:'1'}})
  runtime.store.addReply({id:'reply-resident',ticketId:'ticket_own',channel:'cli',purpose:'result',status:'sent',text:'Done',createdAt:new Date().toISOString()});runtime.store.markDesktopReplySent('reply-resident','desktop-test');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Read a file',(type,text,_preview,_reply,toolEvent)=>{frames.push({type,text,...(toolEvent?{toolEvent}:{})})})
 expect(frames.filter(f=>f.toolEvent).map(f=>f.text)).toEqual(['read_file: completed'])
 expect(JSON.stringify(frames)).not.toContain('PRIVATE_RESIDENT_RESULT')
})
