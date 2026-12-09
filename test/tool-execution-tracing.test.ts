import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {InMemorySpanExporter} from '@opentelemetry/sdk-trace'
import {createAgentTracing} from '../src/harness/tracing.ts'
import {ToolRegistry} from '../src/harness/tools.ts'
import {ToolExecutor} from '../src/harness/tools/executor.ts'
import {Store} from '../src/store/sqlite.ts'
import {Metrics} from '../src/metrics/metrics.ts'
import {SessionJournal} from '../src/harness/session.ts'
import {runTurn} from '../src/harness/loop.ts'
import type {EnvPort,RolePorts} from '../src/shared/ports.ts'
const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const c of cleanups.splice(0))await c()})
function fixture(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-executor-trace-')),store=new Store(home),metrics=new Metrics(home),exporter=new InMemorySpanExporter()
 const tracing=createAgentTracing({LOFIBOT_TRACE_ENABLED:'1'},x=>x,exporter)!
 const tools=new ToolRegistry({store,metrics,tracing,ports:{} as RolePorts,env:{bash:async()=>({code:1,stdout:'',stderr:'failed'})} as unknown as EnvPort,redact:(x:string)=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{}} as never)
 cleanups.push(async()=>{await tracing.shutdown();store.close();fs.rmSync(home,{recursive:true,force:true})})
 return {home,store,metrics,exporter,tracing,tools}
}
it('traces direct executor calls once and marks nonzero shell outcomes without changing result payload',async()=>{
 const f=fixture();expect(await f.tools.invoke({id:'host-call',name:'bash',args:{command:'exit 1'}},{sessionId:'worker_fixture',role:'worker'})).toMatchObject({code:1})
 await f.tracing.flush();const spans=f.exporter.getFinishedSpans();expect(spans).toHaveLength(1);expect(spans[0].name).toBe('tool.bash');expect(spans[0].status.code).toBe(2);expect(spans[0].attributes['lofibot.outcome']).toBe('execution_failed')
 expect(f.store.listDocs('tool_execution')).toHaveLength(1)
})
it('keeps a held reply outcome aligned across receipt and trace',async()=>{
 const f=fixture()
 await new ToolExecutor().execute({call:{id:'held-reply',name:'reply_user',args:{}},
  resolve:async()=>({name:'reply_user',description:'fixture',parameters:{type:'object'}}),
  authorize:()=>{},invoke:async()=>({sent:false,held:true}),
  tracing:f.tracing,store:f.store,scope:{role:'router',sessionId:'router_fixture'}})
 await f.tracing.flush()
 expect(f.store.listDocs<{outcome:string}>('tool_execution')[0]?.outcome).toBe('blocked')
 const span=f.exporter.getFinishedSpans()[0]
 expect(span.attributes['lofibot.outcome']).toBe('blocked')
 expect(span.status.code).toBe(1)
})
it('records a failed model turn as model_failed rather than an unexplained successful return',async()=>{
 const f=fixture();await runTurn({model:{name:'fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>{throw new Error('private-exception')}},tools:f.tools,tracing:f.tracing,metrics:f.metrics,redact:(x:string)=>x,journal:new SessionJournal(path.join(f.home,'sessions'),f.store,()=>{}),log:()=>{},session:{id:'worker_fixture',role:'worker'},prompt:'fixture'})
 await f.tracing.flush();const root=f.exporter.getFinishedSpans().find(s=>s.name==='agent.turn')!;expect(root.status.code).toBe(2);expect(root.attributes['lofibot.outcome']).toBe('model_failed');expect(JSON.stringify(root.attributes)).not.toContain('private-exception')
})
it('keeps a separate complete tool manifest when request history is truncated',async()=>{
 const f=fixture();const tools=Array.from({length:37},(_,i)=>({name:`tool_${i}`,description:'fixture',parameters:{type:'object'}}))
 await f.tracing.run('model.complete','LLM',{}, {role:'worker',messages:Array.from({length:200},()=>({role:'user',content:'x'.repeat(500)})),tools},async()=>({text:'done'}));await f.tracing.flush()
 const attrs=f.exporter.getFinishedSpans()[0].attributes;expect(attrs['lofibot.tools.count']).toBe(37)
 const names=JSON.parse(String(attrs['lofibot.tools.manifest']));expect(names.map((t:{name:string})=>t.name)).toEqual(tools.map(t=>t.name));expect(String(attrs['input.value']).length).toBeLessThanOrEqual(16384)
})
it('keeps an oversized manifest valid JSON with explicit omitted counts',async()=>{
 const f=fixture();const tools=Array.from({length:300},(_,i)=>({name:`tool_${i}_${'x'.repeat(120)}`,description:'fixture',parameters:{type:'object'}}))
 await f.tracing.run('model.complete','LLM',{}, {tools},async()=>({text:'done'}));await f.tracing.flush();const attrs=f.exporter.getFinishedSpans()[0].attributes
 expect(()=>JSON.parse(String(attrs['lofibot.tools.manifest']))).not.toThrow();expect(Number(attrs['lofibot.tools.omitted'])).toBeGreaterThan(0)
})
it('reports explicit tracing initialization reasons without leaking invalid configuration',()=>{
 const statuses:unknown[]=[]
 const create=createAgentTracing as unknown as (...args:unknown[])=>unknown
 expect(create({LOFIBOT_TRACE_ENABLED:'1',LOFIBOT_TRACE_ENDPOINT:'https://user:private-secret@fixture.invalid/v1/traces'},String,undefined,(status:unknown)=>statuses.push(status))).toBeUndefined()
 expect(statuses).toContainEqual({state:'unavailable',reason:'INVALID_ENDPOINT'});expect(JSON.stringify(statuses)).not.toContain('private-secret')
})
it.each([{pause:'approval=fixture',maxSteps:1,outcome:'approval_wait'},{pause:'owner paused',maxSteps:1,outcome:'paused'},{pause:undefined,maxSteps:0,outcome:'budget_exhausted'}])('records explicit turn stop outcome $outcome',async({pause,maxSteps,outcome})=>{
 const f=fixture();await runTurn({model:{name:'fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>({text:'done'})},tools:f.tools,tracing:f.tracing,metrics:f.metrics,redact:x=>x,journal:new SessionJournal(path.join(f.home,'sessions'),f.store,()=>{}),log:()=>{},session:{id:'worker_fixture',role:'worker'},prompt:'fixture',pause:()=>pause,maxSteps})
 await f.tracing.flush();expect(f.exporter.getFinishedSpans().find(s=>s.name==='agent.turn')!.attributes['lofibot.outcome']).toBe(outcome)
})
it('uses one executor span per model call and correlates it to its originating turn and step',async()=>{
 const f=fixture();let step=0;await runTurn({model:{name:'fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>step++===0?{toolCalls:[{id:'from-model',name:'bash',args:{command:'exit 1'}}]}:{text:'done'}},tools:f.tools,tracing:f.tracing,metrics:f.metrics,redact:x=>x,journal:new SessionJournal(path.join(f.home,'sessions'),f.store,()=>{}),log:()=>{},session:{id:'worker_fixture',role:'worker'},prompt:'fixture'})
 await f.tracing.flush();const spans=f.exporter.getFinishedSpans(),root=spans.find(s=>s.name==='agent.turn')!,tools=spans.filter(s=>s.attributes['openinference.span.kind']==='TOOL')
 expect(tools).toHaveLength(1);expect(tools[0].attributes['lofibot.turn_id']).toBe(root.attributes['lofibot.turn_id']);expect(tools[0].attributes['lofibot.step']).toBe('0');expect(root.attributes['lofibot.outcome']).toBe('completed')
})
it('records validation denials with safe machine codes and does not export exception details',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'bad',name:'bash',args:{command:42}},{role:'worker',sessionId:'worker_fixture'})).rejects.toThrow('INVALID_ARGUMENTS');await f.tracing.flush()
 const span=f.exporter.getFinishedSpans()[0];expect(span.status.code).toBe(2);expect(span.attributes['lofibot.error_code']).toBe('INVALID_ARGUMENTS');expect(f.store.listDocs('tool_execution')).toHaveLength(0)
})
it('records discovered MCP calls under their catalog tool name',async()=>{
 const f=fixture();const tools=new ToolRegistry({...f.tools['deps'],mcp:{specs:async()=>[{name:'mcp__fixture__echo',description:'fixture',parameters:{type:'object'}}],invoke:async()=>({ok:true}),close:async()=>{}}})
 await tools.invoke({id:'mcp',name:'mcp__fixture__echo',args:{}},{role:'worker',sessionId:'worker_fixture'});await f.tracing.flush();const span=f.exporter.getFinishedSpans()[0];expect(span.name).toBe('tool.mcp__fixture__echo');expect(span.attributes['tool.name']).toBe('mcp__fixture__echo')
})
it('does not label committed effects failed when saving the success receipt fails',async()=>{
 const f=fixture();let effects=0,writes=0;const original=f.store.putDoc.bind(f.store)
 f.store.putDoc=((kind:string,id:string,value:unknown)=>{if(kind==='tool_execution'&&++writes===2)throw new Error('private-disk-error');return original(kind,id,value)}) as typeof f.store.putDoc
 const tools=new ToolRegistry({...f.tools['deps'],env:{bash:async()=>{effects++;return{code:0,stdout:'done',stderr:''}}} as unknown as EnvPort})
 await expect(tools.invoke({id:'committed',name:'bash',args:{command:'fixture'}},{role:'worker',sessionId:'worker_fixture'})).rejects.toMatchObject({code:'OUTCOME_UNKNOWN',retryable:false})
 expect(effects).toBe(1);const receipt=f.store.listDocs<{outcome:string;executionOutcome:string}>('tool_execution')[0];expect(receipt.outcome).toBe('unknown');expect(receipt.executionOutcome).toBe('succeeded')
})
it('reports export failure when the exporter never calls back',async()=>{
 const statuses:unknown[]=[]
 const tracing=createAgentTracing({LOFIBOT_TRACE_ENABLED:'1'},String,{export(){},shutdown:async()=>{}},status=>statuses.push(status))!
 try {await tracing.run('fixture','CHAIN',{},undefined,async()=>1);await tracing.flush();expect(tracing.diagnostics?.().state).toBe('export_failed');expect(statuses).toContainEqual({state:'export_failed',reason:'EXPORT_FAILED'})}finally{await tracing.shutdown()}
})

it.each([false,true])('does not report success when configured receipt store closes (beforeDispatch=%s)',async(beforeDispatch)=>{
 let open=!beforeDispatch,effects=0
 const receipts:unknown[]=[]
 const store={get isOpen(){return open},atomic:<T>(run:()=>T)=>run(),putDoc:(_kind:string,_id:string,value:unknown)=>receipts.push(value)} as unknown as Store
 const execution=new ToolExecutor().execute({call:{id:'closed-store',name:'fixture',args:{}},store,
  resolve:async()=>({name:'fixture',description:'fixture',parameters:{type:'object'}}),authorize:()=>{},
  invoke:async()=>{effects++;open=false;return {sent:true}}})
 await expect(execution).rejects.toMatchObject({code:beforeDispatch?'NOT_AVAILABLE':'OUTCOME_UNKNOWN'})
 expect(effects).toBe(beforeDispatch?0:1)
 expect(receipts).toHaveLength(beforeDispatch?0:1)
})

it('retains textual tool result payloads while filtering binary and secret content',async()=>{
 const f=fixture()
 const tools=new ToolRegistry({...f.tools['deps'],redact:(value:string)=>value.replaceAll('known-private','[redacted]'),env:{readFile:async()=> 'visible tool output known-private'} as unknown as EnvPort})
 await tools.invoke({id:'read-result',name:'read_file',args:{path:'fixture.txt'}},{role:'worker',sessionId:'worker_fixture'})
 await f.tracing.flush()
 const output=String(f.exporter.getFinishedSpans()[0].attributes['output.value'])
 expect(output).toContain('visible tool output')
 expect(output).not.toContain('known-private')
})

it('durably claims a call identity within one host turn without globally blocking reused IDs',async()=>{
 const f=fixture();let effects=0
 const tools=new ToolRegistry({...f.tools['deps'],env:{bash:async()=>{effects++;return {code:0,stdout:'done',stderr:''}}} as unknown as EnvPort})
 const call={id:'same-call',name:'bash',args:{command:'fixture'}}
 const scope={role:'worker' as const,sessionId:'worker_fixture',turnId:'host-turn-one'}
 await tools.invoke(call,scope)
 await expect(tools.invoke(call,scope)).rejects.toMatchObject({code:'DUPLICATE_TOOL_CALL'})
 expect(effects).toBe(1)
 await tools.invoke(call,{...scope,turnId:'host-turn-two'})
 expect(effects).toBe(2)
})
it('preserves the current input and newest history independently of older history budget',async()=>{
 const f=fixture()
 const messages=[...Array.from({length:100},()=>({role:'user',content:'OLD'.repeat(1500)})),{role:'user',content:'CURRENT_INPUT_SENTINEL'},{role:'tool',content:'LATEST_RESULT_SENTINEL'}]
 await f.tracing.run('model.complete','LLM',{}, {messages,tools:[]},async()=>({text:'done'}))
 await f.tracing.flush()
 const attrs=f.exporter.getFinishedSpans()[0].attributes
 expect(attrs['input.value']).toContain('CURRENT_INPUT_SENTINEL')
 expect(attrs['input.value']).toContain('LATEST_RESULT_SENTINEL')
 expect(attrs['lofibot.current_input']).toContain('CURRENT_INPUT_SENTINEL')
 expect(attrs['lofibot.history_omitted']).toBe(90)
})
