import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { workerSessionId } from '../src/harness/session.ts'
import type { CompletionRequest, Model } from '../src/harness/model.ts'
import { tempHome } from './fixtures.ts'
const runtimes:Runtime[]=[]
afterEach(async()=>{for(const r of runtimes.splice(0)){await r.finish();fs.rmSync(r.home,{recursive:true,force:true})}})
function fixture(script:(request:CompletionRequest)=>ReturnType<Model['complete']>){
 const runtime=Runtime.create({home:tempHome(),model:{name:'job-model-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:script},jobDelayMs:0,env:{LOFIBOT_AUTO_DREAM:'0'}});runtimes.push(runtime)
 const ticketId='real-job-ticket',sessionId=workerSessionId(ticketId),now=new Date().toISOString()
 runtime.store.putDoc('ticket',ticketId,{id:ticketId,title:'Fixture',brief:'Fixture',mandate:{strength:'explicit',policyVersion:'policy-v1',scope:'Write local text notes only',actor:'you',basis:'addressed'},threadKeys:['cli:local'],channels:[{source:'cli',thread:'local'}],inputs:[],assignments:[{id:'assignment',state:'running',speculative:false,startedAt:now}],speculative:false,originTriggerId:'fixture-trigger',createdAt:now})
 const ctx={role:'worker' as const,sessionId,ticketId},tools=runtime['tools']
 return{runtime,ctx,tools,ticketId,sessionId}
}
function child(request:CompletionRequest){return request.messages[0]?.content.includes('bounded local-text child')??false}
describe('real bounded child jobs',()=>{
 it('runs distinct tasks in distinct sessions and returns actual owned text artifacts',async()=>{
  const sessions=new Set<string>(),surfaces:string[][]=[]
  const f=fixture(async request=>{
   if(!child(request))return{text:'parent acknowledged'}
   const prompt=request.messages.find(m=>m.role==='user')!.content
   const input=JSON.parse(prompt);sessions.add(input.executorSessionId);surfaces.push(request.tools.map(t=>t.name))
   if(!request.messages.some(m=>m.role==='tool'))return{toolCalls:[{id:'write',name:'write_file',args:{path:'result.txt',body:`actual:${input.task}`}}]}
   return{text:`finished:${input.task}`}
  })
  const a=await f.tools.invoke({id:'a',name:'start_job',args:{name:'alpha',task:'alpha-task'}},f.ctx) as{jobId:string}
  const b=await f.tools.invoke({id:'b',name:'start_job',args:{name:'beta',task:'beta-task'}},f.ctx) as{jobId:string}
  await f.runtime.jobsSettled()
  const ra=await f.tools.invoke({id:'ra',name:'read_job_result',args:{jobId:a.jobId}},f.ctx)
  const rb=await f.tools.invoke({id:'rb',name:'read_job_result',args:{jobId:b.jobId}},f.ctx)
  expect(ra).toMatchObject({state:'succeeded',summary:'finished:alpha-task',artifacts:[{path:'result.txt',text:'actual:alpha-task'}]})
  expect(rb).toMatchObject({state:'succeeded',summary:'finished:beta-task',artifacts:[{path:'result.txt',text:'actual:beta-task'}]})
  expect(sessions.size).toBe(2);expect(sessions.has(f.sessionId)).toBe(false)
  expect(f.runtime.store.listSessions().filter(row=>sessions.has(row.id)).map(row=>row.status)).toEqual(['idle','idle'])
  expect(surfaces.every(names=>names.length===2&&names.includes('read_file')&&names.includes('write_file'))).toBe(true)
  await expect(f.tools.invoke({id:'foreign',name:'read_job_result',args:{jobId:a.jobId}},{...f.ctx,sessionId:'foreign'})).rejects.toThrow(/ownership/)
 })
 it('rejects taskless and speculative jobs before a row is created',async()=>{
  const f=fixture(async()=>({text:'unused'}))
  await expect(f.tools.invoke({id:'empty',name:'start_job',args:{name:'empty'}},f.ctx)).rejects.toMatchObject({code:'INVALID_ARGUMENTS'})
  const ticket=f.runtime.store.getDoc<Record<string,unknown>>('ticket',f.ticketId)!
  f.runtime.store.putDoc('ticket',f.ticketId,{...ticket,speculative:true})
  await expect(f.tools.invoke({id:'spec',name:'start_job',args:{name:'spec',task:'work'}},f.ctx)).rejects.toThrow(/speculative/)
  expect(f.runtime.store.listJobs()).toHaveLength(0)
 })
 it('fails a legacy timer-only job instead of marking unexecuted work successful',async()=>{
  const f=fixture(async()=>({text:'unused'})),job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'legacy'})
  f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
  expect(f.runtime.store.getJob(job.id)?.status).toBe('failed')
  expect(f.runtime.store.getDoc('job_execution',job.id)).toMatchObject({version:1,state:'failed',errorCode:'LEGACY_EXECUTION_UNAVAILABLE'})
 })
 it('revokes an active child on stop and does not execute returned late tool calls',async()=>{
  let entered=false,release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const f=fixture(async request=>{if(!child(request))return{text:'parent'};entered=true;await gate;return{toolCalls:[{id:'late',name:'write_file',args:{path:'late.txt',body:'must-not-write'}}]}})
  const started=await f.tools.invoke({id:'start',name:'start_job',args:{name:'cancel',task:'wait'}},f.ctx) as{jobId:string}
  try{await vi.waitFor(()=>expect(entered).toBe(true));await f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:started.jobId}},f.ctx)}finally{release()}
  await f.runtime.jobsSettled()
  expect(await f.tools.invoke({id:'result',name:'read_job_result',args:{jobId:started.jobId}},f.ctx)).toMatchObject({state:'cancelled',artifacts:[]})
 })
 it('does not report max-step exhaustion or forbidden parent tools as success',async()=>{
  const f=fixture(async request=>!child(request)?{text:'parent'}:{toolCalls:[{id:'parent-operation',name:'report_to_router',args:{text:'fake success'}}]})
  const started=await f.tools.invoke({id:'start',name:'start_job',args:{name:'denied',task:'attempt forbidden'}},f.ctx) as{jobId:string}
  await f.runtime.jobsSettled()
  expect(await f.tools.invoke({id:'r',name:'read_job_result',args:{jobId:started.jobId}},f.ctx)).toMatchObject({state:'failed',errorCode:'CHILD_TOOL_DENIED'})
 })
})
it('stops in-flight parent completion tools after the completion delivery is cancelled',async()=>{
 let entered=false,release!:()=>void
 const gate=new Promise<void>(resolve=>{release=resolve})
 const f=fixture(async request=>{
  if(child(request))return{text:'child complete'}
  entered=true;await gate
  return{toolCalls:[{id:'parent-late-write',name:'write_file',args:{path:'parent-late.txt',body:'must-not-apply'}}]}
 })
 const started=await f.tools.invoke({id:'start',name:'start_job',args:{name:'parent-cancel',task:'finish immediately'}},f.ctx) as{jobId:string}
 try{await vi.waitFor(()=>expect(entered).toBe(true));await f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:started.jobId}},f.ctx)}finally{release()}
 await f.runtime.jobsSettled()
 await expect(f.tools['deps'].env.readFile(f.sessionId,'parent-late.txt')).rejects.toThrow()
})
it('copies only explicit text inputs and cleans child workspaces while retaining artifact content',async()=>{
 const f=fixture(async request=>{
  if(!child(request))return{text:'parent'}
  const results=request.messages.filter(m=>m.role==='tool')
  if(!results.length)return{toolCalls:[{id:'read',name:'read_file',args:{path:'input.txt'}}]}
  if(results.length===1)return{toolCalls:[{id:'write',name:'write_file',args:{path:'result.txt',body:JSON.parse(results[0]!.content).text+' processed'}}]}
  return{text:'input processed'}
 })
 await f.tools['deps'].env.writeFile(f.sessionId,'input.txt','explicit input')
 const started=await f.tools.invoke({id:'input',name:'start_job',args:{name:'input-task',task:'process input',inputs:['input.txt']}},f.ctx) as{jobId:string}
 await f.runtime.jobsSettled()
 const result=await f.tools.invoke({id:'read',name:'read_job_result',args:{jobId:started.jobId}},f.ctx) as{executorSessionId:string;artifacts:{text:string}[]}
 expect(result.artifacts[0]?.text).toBe('explicit input processed')
 await expect(f.tools['deps'].env.readFile(result.executorSessionId,'result.txt',{isolated:true})).rejects.toThrow()
 await expect(f.tools['deps'].env.readFile(f.sessionId,'result.txt')).rejects.toThrow()
})
it('marks step exhaustion failed and requires every team member to complete real work',async()=>{
 let counter=0
 const f=fixture(async request=>{
  if(!child(request))return{text:'parent'}
  const task=JSON.parse(request.messages.find(m=>m.role==='user')!.content).task
  if(task==='endless')return{toolCalls:[{id:`write-${counter++}`,name:'write_file',args:{path:'loop.txt',body:'unfinished'}}]}
  return{text:`real:${task}`}
 })
 const team=await f.tools.invoke({id:'team',name:'spawn_team',args:{members:[{name:'alpha',task:'first'},{name:'beta',task:'second'}]}},f.ctx) as{teamId:string;members:{jobId:string}[]}
 const unfinished=await f.tools.invoke({id:'before',name:'complete_team',args:{teamId:team.teamId}},f.ctx)
 expect(unfinished).toMatchObject({completed:false})
 const endless=await f.tools.invoke({id:'loop',name:'start_job',args:{name:'loop',task:'endless'}},f.ctx) as{jobId:string}
 await f.runtime.jobsSettled()
 const done=f.runtime.teams.getTeam(team.teamId)!
 expect(done.members.map(m=>m.report)).toEqual(['real:first','real:second'])
 expect(done.members.every(m=>m.status==='succeeded')).toBe(true)
 expect(await f.tools.invoke({id:'endless-result',name:'read_job_result',args:{jobId:endless.jobId}},f.ctx)).toMatchObject({state:'failed',errorCode:'STEP_BUDGET_EXHAUSTED',artifacts:[]})
})
it('recovers an interrupted execution as unknown without replaying the model',async()=>{
 let childCalls=0
 const f=fixture(async request=>{if(child(request))childCalls++;return{text:'unused'}})
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'interrupted'})
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'never replay',inputs:[],state:'running',delivery:'pending',artifacts:[],processId:999999})
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(await f.tools.invoke({id:'read',name:'read_job_result',args:{jobId:job.id}},f.ctx)).toMatchObject({state:'unknown',errorCode:'INTERRUPTED_EXECUTION'})
 expect(childCalls).toBe(0)
})
it('redacts child tool arguments before writing the durable journal',async()=>{
 const secret='sk-fixture-known-secret-1234567890'
 const home=tempHome(),now=new Date().toISOString()
 const runtime=Runtime.create({home,env:{LOFIBOT_API_KEY:secret,LOFIBOT_AUTO_DREAM:'0'},model:{name:'secret-child-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async request=>!child(request)?{text:'parent'}:request.messages.some(m=>m.role==='tool')?{text:'saved'}:{toolCalls:[{id:secret,name:'write_file',args:{path:'result.txt',body:secret}}]}}});runtimes.push(runtime)
 const ticketId='secret-ticket',sessionId=workerSessionId(ticketId),ctx={role:'worker' as const,sessionId,ticketId}
 runtime.store.putDoc('ticket',ticketId,{id:ticketId,title:'secret fixture',brief:'fixture',mandate:{strength:'explicit',policyVersion:'policy-v1',scope:'fixture',actor:'you',basis:'addressed'},channels:[{source:'cli',thread:'local'}],threadKeys:['cli:local'],inputs:[],assignments:[{id:'assignment',state:'running',speculative:false,startedAt:now}],speculative:false,originTriggerId:'fixture',createdAt:now})
 await runtime['tools'].invoke({id:'start',name:'start_job',args:{name:'secret',task:'save note'}},ctx);await runtime.jobsSettled()
 expect(runtime.store.listMessages().map(row=>row.body).join('\n')).not.toContain(secret)
})
it.each(['.git/config','.env','.aws/credentials','.ssh/id_rsa','.lofibot/lofibot.db'])('refuses credential/runtime input manifest %s before creating a child',async input=>{
 const f=fixture(async()=>({text:'unused'}))
 await expect(f.tools.invoke({id:'unsafe-input',name:'start_job',args:{name:'unsafe',task:'work',inputs:[input]}},f.ctx)).rejects.toThrow(/relative text path/)
 expect(f.runtime.store.listJobs()).toHaveLength(0)
})
it('revokes queued and active children on Runtime.finish, even if the model ignores cancellation',async()=>{
 let entered=false,release!:()=>void
 const gate=new Promise<void>(resolve=>{release=resolve})
 const f=fixture(async request=>{if(!child(request))return{text:'parent'};entered=true;await gate;return{toolCalls:[{id:'after-finish',name:'write_file',args:{path:'late.txt',body:'unsafe'}}]}})
 await f.tools.invoke({id:'active',name:'start_job',args:{name:'active',task:'wait'}},f.ctx)
 await f.tools.invoke({id:'queued',name:'start_job',args:{name:'queued',task:'wait'}},f.ctx)
 await vi.waitFor(()=>expect(entered).toBe(true))
 try{await f.runtime.finish();expect(f.runtime.store.isOpen).toBe(false)}finally{release()}
})
it('fails a malformed workspace lease without applying cleanup to a parent directory',async()=>{
 const f=fixture(async()=>({text:'done'}))
 await f.tools['deps'].env.writeFile(f.sessionId,'parent-keep.txt','keep')
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'bad-lease'})
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'..',leaseId:'invalid',task:'work',inputs:[],state:'queued',delivery:'pending',artifacts:[]})
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(await f.tools['deps'].env.readFile(f.sessionId,'parent-keep.txt')).toBe('keep')
 expect(f.runtime.store.getDoc('job_execution',job.id)).toMatchObject({state:'failed',errorCode:'INVALID_EXECUTION_BINDING'})
})
it('delivers a durable successful result after restart without reexecuting the child',async()=>{
 let childCalls=0,parentCalls=0
 const f=fixture(async request=>{if(child(request))childCalls++;else parentCalls++;return{text:'recovered result acknowledged'}})
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'completed-before-crash'})
 f.runtime.store.completeJob(job.id,'succeeded')
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'already completed',inputs:[],state:'succeeded',delivery:'pending',artifacts:[],summary:'durable completed work'})
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(childCalls).toBe(0);expect(parentCalls).toBe(1)
 expect(f.runtime.store.getDoc('job_execution',job.id)).toMatchObject({state:'succeeded',delivery:'delivered'})
})
it('does not replay a claimed parent completion after its owner process dies',async()=>{
 let parentCalls=0
 const f=fixture(async request=>{if(!child(request))parentCalls++;return{text:'fixture'}})
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'claimed-before-crash'})
 f.runtime.store.completeJob(job.id,'succeeded')
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'already completed',inputs:[],state:'succeeded',delivery:'pending',artifacts:[],summary:'retained result'})
 f.runtime.store.putDoc('job_completion',job.id,{prompt:`JOB_DONE jobId=${job.id}`,phase:'claimed',processId:2147483000})
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(parentCalls).toBe(0)
 expect(f.runtime.store.getDoc('job_execution',job.id)).toMatchObject({state:'succeeded',delivery:'unknown'})
 expect(f.runtime.store.getDoc('job_completion',job.id)).toBeUndefined()
 expect(f.runtime.store.listMessages().map(row=>row.body).join('\n')).toContain(`JOB_RESULT_DELIVERY_UNKNOWN jobId=${job.id}`)
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(parentCalls).toBe(0)
 expect(f.runtime.store.listMessages().map(row=>row.body).join('\n').match(/JOB_RESULT_DELIVERY_UNKNOWN/g)).toHaveLength(1)
})
it('reconciles an orphaned completion claim on startup without an inbox job link',async()=>{
 const parent=vi.fn(async()=>({text:'must not replay'}))
 const f=fixture(parent)
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'orphaned-claim'})
 f.runtime.store.completeJob(job.id,'succeeded')
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'completed child',inputs:[],state:'succeeded',delivery:'pending',artifacts:[],summary:'retained result'})
 f.runtime.store.putDoc('job_completion',job.id,{prompt:`JOB_DONE jobId=${job.id}`,phase:'claimed',processId:2147483000})
 await f.runtime.finish();runtimes.splice(runtimes.indexOf(f.runtime),1)
 const restored=Runtime.create({home:f.runtime.home,model:{name:'MockModel',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:parent},jobDelayMs:0,env:{LOFIBOT_AUTO_DREAM:'0'}})
 runtimes.push(restored)
 restored.start({assessPending:false});await restored.jobsSettled()
 expect(restored.store.getDoc('job_execution',job.id)).toMatchObject({delivery:'unknown'})
 expect(restored.store.getDoc('job_completion',job.id)).toBeUndefined()
 expect(restored.store.listMessages().map(row=>row.body).join('\n')).toContain(`JOB_RESULT_DELIVERY_UNKNOWN jobId=${job.id}`)
 expect(parent).not.toHaveBeenCalled()
})
it('places the unknown delivery hint before the recovered parent turn',async()=>{
 const f=fixture(async()=>({text:'fixture'}))
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'claimed-recovery-order'})
 f.runtime.store.completeJob(job.id,'succeeded')
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'completed child',inputs:[],state:'succeeded',delivery:'pending',artifacts:[],summary:'retained result'})
 f.runtime.store.putDoc('job_completion',job.id,{prompt:`JOB_DONE jobId=${job.id}`,phase:'claimed',processId:2147483000})
 await f.runtime.finish();runtimes.splice(runtimes.indexOf(f.runtime),1)
 const requests:CompletionRequest[]=[]
 const restored=Runtime.create({home:f.runtime.home,model:{name:'recovery-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async request=>{requests.push(request);return{text:'observed'}}},jobDelayMs:0,env:{LOFIBOT_AUTO_DREAM:'0'}})
 runtimes.push(restored)
 restored.start({assessPending:false});await restored.jobsSettled()
 expect(restored.store.getDoc('job_execution',job.id)).toMatchObject({delivery:'unknown'})
 expect(requests.some(request=>request.messages.some(message=>message.content.includes(`JOB_RESULT_DELIVERY_UNKNOWN jobId=${job.id}`)))).toBe(true)
 expect(requests.some(request=>request.messages.some(message=>message.content.includes(`JOB_DONE jobId=${job.id}`)))).toBe(false)
})
it('marks delivery unknown when finalizing a completed parent turn fails',async()=>{
 let parentCalls=0
 const f=fixture(async request=>{if(!child(request))parentCalls++;return{text:'fixture'}})
 const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'finalization-fault'})
 f.runtime.store.completeJob(job.id,'succeeded')
 f.runtime.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:f.sessionId,ticketId:f.ticketId,executorSessionId:'child_11111111-1111-4111-8111-111111111111',leaseId:'22222222-2222-4222-8222-222222222222',task:'completed child',inputs:[],state:'succeeded',delivery:'pending',artifacts:[],summary:'retained result'})
 const original=f.runtime.store.deleteDoc.bind(f.runtime.store)
 let fault=true
 const remove=vi.spyOn(f.runtime.store,'deleteDoc').mockImplementation((kind,id)=>{
  if(kind==='job_completion'&&id===job.id&&fault){fault=false;throw new Error('fixture finalization fault')}
  return original(kind,id)
 })
 try {
  f.runtime.harness.scheduleJob(job)
  await expect(f.runtime.jobsSettled()).rejects.toThrow('fixture finalization fault')
 } finally { remove.mockRestore() }
 await expect(f.runtime.harness.jobsSettled()).rejects.toThrow('fixture finalization fault')
 await f.runtime.harness.jobsSettled()
 expect(parentCalls).toBe(1)
 expect(f.runtime.store.getDoc('job_execution',job.id)).toMatchObject({state:'succeeded',delivery:'unknown'})
 expect(f.runtime.store.getDoc('job_completion',job.id)).toBeUndefined()
 f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
 expect(parentCalls).toBe(1)
 expect(f.runtime.store.listMessages().map(row=>row.body).join('\n').match(/JOB_RESULT_DELIVERY_UNKNOWN/g)).toHaveLength(1)
})
it('redacts direct team task and labels before durable execution records are created',async()=>{
 const secret='sk-direct-team-fixture-1234567890'
 const runtime=Runtime.create({home:tempHome(),env:{LOFIBOT_API_KEY:secret,LOFIBOT_AUTO_DREAM:'0'},model:{name:'team-secret-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>({text:'done'})},jobDelayMs:0});runtimes.push(runtime)
 const ticketId='team-secret-ticket',sessionId=workerSessionId(ticketId),now=new Date().toISOString()
 runtime.store.putDoc('ticket',ticketId,{id:ticketId,title:'fixture',brief:'fixture',mandate:{strength:'explicit',policyVersion:'policy-v1',scope:'fixture',actor:'you',basis:'addressed'},threadKeys:['cli:local'],channels:[{source:'cli',thread:'local'}],inputs:[],assignments:[{id:'assignment',state:'running',speculative:false,startedAt:now}],speculative:false,originTriggerId:'fixture',createdAt:now})
 const result=await runtime['tools'].invoke({id:'team',name:'spawn_team',args:{members:[{name:secret,task:secret,role:secret}]}},{role:'worker',sessionId,ticketId}) as{members:{jobId:string}[]}
 expect(JSON.stringify(runtime.store.getDoc('job_execution',result.members[0]!.jobId))).not.toContain(secret)
 expect(JSON.stringify(runtime.store.listJobs())).not.toContain(secret)
 expect(JSON.stringify(runtime.store.listDocs('team'))).not.toContain(secret)
})
