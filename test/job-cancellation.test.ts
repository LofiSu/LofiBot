import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { workerSessionId } from '../src/harness/session.ts'
import type { Model } from '../src/harness/model.ts'
import { tempHome } from './fixtures.ts'
const fixtures: Runtime[]=[]
afterEach(async()=>{for(const runtime of fixtures.splice(0)){await runtime.finish();fs.rmSync(runtime.home,{recursive:true,force:true})}})
function fixture(){
 const seen:string[]=[]
 const model:Model={name:'job-cancellation-fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async req=>{seen.push(req.messages.filter(m=>m.role==='user').at(-1)?.content??'');return{text:'done'}}}
 const runtime=Runtime.create({home:tempHome(),model,jobDelayMs:0,env:{LOFIBOT_AUTO_DREAM:'0'}});fixtures.push(runtime)
 const ticketId='job-ticket',sessionId=workerSessionId(ticketId),now=new Date().toISOString()
 runtime.store.putDoc('ticket',ticketId,{id:ticketId,title:'Fixture',brief:'Fixture',mandate:{strength:'explicit',policyVersion:'policy-v1',scope:'fixture',actor:'you',basis:'addressed'},threadKeys:['cli:local'],channels:[{source:'cli',thread:'local'}],inputs:[],assignments:[{id:'assignment',state:'running',speculative:false,startedAt:now}],speculative:false,originTriggerId:'fixture-trigger',createdAt:now})
 const tools=runtime['tools'],ctx={role:'worker' as const,sessionId,ticketId}
 return{runtime,seen,ticketId,sessionId,tools,ctx}
}
function blockQueue(runtime:Runtime,sessionId:string){
 let release!:()=>void
 const barrier=new Promise<void>(resolve=>{release=resolve})
 const enqueue=runtime.harness as unknown as{enqueue<T>(id:string,fn:()=>Promise<T>):Promise<T>}
 void enqueue.enqueue(sessionId,()=>barrier)
 return release
}
describe('job ownership and continuation cancellation',()=>{
 it('does not let a worker stop another session or ticket job',async()=>{
  const f=fixture(),job=f.runtime.store.createJob({sessionId:'worker_other',ticketId:'other',name:'foreign'})
  await expect(f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:job.id}},f.ctx)).rejects.toThrow(/ownership/)
  expect(f.runtime.store.getJob(job.id)?.status).toBe('running')
 })
 it('does not claim an absent job was stopped',async()=>{
  const f=fixture();await expect(f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:'absent'}},f.ctx)).rejects.toThrow(/not found/)
 })
 it('cancels a completion already queued without rewriting a successful execution',async()=>{
  const f=fixture(),release=blockQueue(f.runtime,f.sessionId)
  const job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'queued'})
  // A completed execution with a durable pending notification must still be cancellable.
  f.runtime.store.completeJob(job.id,'succeeded');f.runtime.store.putDoc('job_completion',job.id,{prompt:'JOB_DONE\nqueued-fixture'})
  f.runtime.harness.scheduleJob(job)
  try{
   await vi.waitFor(()=>expect(f.runtime.log.text()).toContain(`completion trigger session=${f.sessionId} jobId=${job.id}`))
   const result=await f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:job.id}},f.ctx)
   expect(result).toMatchObject({status:'succeeded',completion:'cancelled'})
  }finally{release()}
  await f.runtime.jobsSettled()
  expect(f.seen.some(p=>p.includes('queued-fixture'))).toBe(false)
  expect(f.runtime.store.getJob(job.id)?.status).toBe('succeeded')
 })
 it('does not replay a stopped persisted completion',async()=>{
  const f=fixture(),job=f.runtime.store.createJob({sessionId:f.sessionId,ticketId:f.ticketId,name:'stopped'})
  f.runtime.store.completeJob(job.id,'stopped');f.runtime.store.putDoc('job_completion',job.id,{prompt:'JOB_DONE\nrestored-stopped'})
  f.runtime.harness.scheduleJob(job);await f.runtime.jobsSettled()
  expect(f.seen.some(p=>p.includes('restored-stopped'))).toBe(false)
  expect(f.runtime.store.getDoc('job_completion',job.id)).toBeUndefined()
 })
 it('derives team member terminal status from the job and never manufactures success',async()=>{
  const f=fixture(),team=f.runtime.teams.spawnTeam({parentSessionId:f.sessionId,ticketId:f.ticketId,members:[{name:'alpha'}]})
  const unfinished=f.runtime.teams.completeTeam(team.id)!
  expect(unfinished.completedAt).toBeUndefined();expect(unfinished.members[0].status).toBe('running')
  await f.tools.invoke({id:'stop',name:'stop_job',args:{jobId:team.members[0].jobId}},f.ctx)
  expect(f.runtime.store.getDoc<{members:{status:string}[]}>('team',team.id)?.members[0]?.status).toBe('stopped')
  const stopped=f.runtime.teams.getTeam(team.id)!
  expect(stopped.members[0].status).toBe('stopped')
  expect(f.runtime.teams.completeTeam(team.id)?.members[0].status).toBe('stopped')
 })
})
