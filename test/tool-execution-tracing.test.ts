import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {InMemorySpanExporter} from '@opentelemetry/sdk-trace'
import {createAgentTracing} from '../src/harness/tracing.ts'
import {ToolRegistry} from '../src/harness/tools.ts'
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
