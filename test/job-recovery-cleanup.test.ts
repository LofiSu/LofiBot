import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { ChildJobRunner } from '../src/harness/jobs.ts'
import { workerSessionId } from '../src/harness/session.ts'
import { tempHome } from './fixtures.ts'
const runtimes:Runtime[]=[]
afterEach(async()=>{for(const r of runtimes.splice(0)){await r.finish();fs.rmSync(r.home,{recursive:true,force:true})}})
async function fixture(processId:number|undefined){
 const r=Runtime.create({home:tempHome(),env:{LOFIBOT_AUTO_DREAM:'0'},model:{name:'cleanup-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>({text:'never executed'})}});runtimes.push(r)
 const ticketId='cleanup-ticket',sessionId=workerSessionId(ticketId),child='child_11111111-1111-4111-8111-111111111111',now=new Date().toISOString()
 r.store.putDoc('ticket',ticketId,{id:ticketId,ended:undefined,speculative:false,channels:[],assignments:[]})
 const job=r.store.createJob({sessionId,ticketId,name:'recover'})
 await r['tools']['deps'].env.writeFile(child,'private.txt','private proposed content',{isolated:true})
 r.store.upsertSession({id:child,role:'worker',ticketId,status:'running',heartbeat:now,createdAt:now})
 r.store.putDoc('job_execution',job.id,{version:1,jobId:job.id,ownerSessionId:sessionId,ticketId,executorSessionId:child,leaseId:'22222222-2222-4222-8222-222222222222',task:'interrupted',inputs:[],state:'running',delivery:'pending',artifacts:[],processId})
 const complete=vi.fn(async()=>({text:'must not replay'}))
 const runner=new ChildJobRunner({store:r.store,env:r['tools']['deps'].env,model:{name:'unused',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete},journal:r.harness['opts'].journal,redact:x=>x,log:()=>{}})
 return{r,job,child,runner,complete}
}
describe('stale child execution cleanup',()=>{
 it('cleans private scratch and settles the session only after its owner is definitely gone',async()=>{
  // Reuse the repository liveness rule: only ESRCH means gone.
  const kill=vi.spyOn(process,'kill').mockImplementation((pid,signal)=>{
   if(pid===999999&&signal===0)throw Object.assign(new Error('gone'),{code:'ESRCH'})
   throw new Error('unexpected liveness probe')
  })
  try{
   const f=await fixture(999999);await f.runner.run(f.job)
   expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'unknown',errorCode:'INTERRUPTED_EXECUTION',cleanupState:'complete'})
   expect(f.r.store.listSessions().find(s=>s.id===f.child)?.status).toBe('idle')
   await expect(f.r['tools']['deps'].env.readFile(f.child,'private.txt',{isolated:true})).rejects.toThrow()
   expect(f.complete).not.toHaveBeenCalled()
  }finally{kill.mockRestore()}
 })
 it.each([process.pid,undefined])('does not take over or delete a lease with a live or unknown owner: %s',async processId=>{
  const f=await fixture(processId);await f.runner.run(f.job)
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'running',delivery:'pending'})
  expect(f.r.store.getJob(f.job.id)?.status).toBe('running')
  expect(f.r.store.listSessions().find(s=>s.id===f.child)?.status).toBe('running')
  expect(await f.r['tools']['deps'].env.readFile(f.child,'private.txt',{isolated:true})).toBe('private proposed content')
  f.runner.stop()
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'running'})
  expect(f.complete).not.toHaveBeenCalled()
 })
})
it('defers cleanup when process existence cannot be checked due to EPERM',async()=>{
 const kill=vi.spyOn(process,'kill').mockImplementation(()=>{throw Object.assign(new Error('permission'),{code:'EPERM'})})
 try{
  const f=await fixture(999999);await f.runner.run(f.job)
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'running',delivery:'pending'})
  expect(await f.r['tools']['deps'].env.readFile(f.child,'private.txt',{isolated:true})).toBe('private proposed content')
  expect(f.complete).not.toHaveBeenCalled()
 }finally{kill.mockRestore()}
})
it('retains a failed cleanup obligation and retries it without replaying work',async()=>{
 const kill=vi.spyOn(process,'kill').mockImplementation(()=>{throw Object.assign(new Error('gone'),{code:'ESRCH'})})
 try{
  const f=await fixture(999999),env=f.r['tools']['deps'].env,discard=env.discardIsolated!
  env.discardIsolated=()=>{throw new Error('fixture cleanup unavailable')}
  await f.runner.run(f.job)
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'unknown',cleanupState:'pending'})
  expect(await env.readFile(f.child,'private.txt',{isolated:true})).toBe('private proposed content')
  env.discardIsolated=discard
  await f.runner.run(f.job)
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'unknown',cleanupState:'complete'})
  await expect(env.readFile(f.child,'private.txt',{isolated:true})).rejects.toThrow()
  expect(f.complete).not.toHaveBeenCalled()
 }finally{kill.mockRestore()}
})
it('does not clean or overwrite a lease replaced while owner liveness was checked',async()=>{
 const f=await fixture(999999),replacement='33333333-3333-4333-8333-333333333333'
 const kill=vi.spyOn(process,'kill').mockImplementation(()=>{
  const previous=f.r.store.getDoc<Record<string,unknown>>('job_execution',f.job.id)!
  f.r.store.putDoc('job_execution',f.job.id,{...previous,leaseId:replacement,processId:process.pid})
  throw Object.assign(new Error('old owner gone'),{code:'ESRCH'})
 })
 try{
  await f.runner.run(f.job)
  expect(f.r.store.getDoc('job_execution',f.job.id)).toMatchObject({state:'running',leaseId:replacement,processId:process.pid})
  expect(await f.r['tools']['deps'].env.readFile(f.child,'private.txt',{isolated:true})).toBe('private proposed content')
  expect(f.complete).not.toHaveBeenCalled()
 }finally{kill.mockRestore()}
})
