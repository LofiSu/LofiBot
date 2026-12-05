import {mkdtempSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';import {tmpdir} from 'node:os';import {join} from 'node:path';
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const {Runtime}=await import(`${root}/src/runtime.ts`);
const {HttpOpenAI,HttpAnthropic}=await import(`${root}/src/harness/model.ts`);
const {runTurn}=await import(`${root}/src/harness/loop.ts`);
const results={};
const originalLog=console.log; console.log=()=>{};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function make(){const home=mkdtempSync(join(tmpdir(),'lofibot-job-audit-')); const seen=[]; const model={name:'audit',classify:()=>({hit:true,reason:'audit'}),complete:async req=>{seen.push(req.messages.filter(m=>m.role==='user').at(-1)?.content);return {text:'done'}}};const runtime=Runtime.create({home,model,jobDelayMs:0,env:{}});const ticketId='audit-ticket',sessionId=`worker_${ticketId}`;runtime.store.putDoc('ticket',ticketId,{id:ticketId,title:'Audit',brief:'Audit',mandate:{strength:'explicit',policyVersion:'policy-v1',scope:'audit',actor:'you',basis:'addressed'},threadKeys:['cli:local'],channels:[{source:'cli',thread:'local'}],inputs:[],assignments:[{id:'asg-audit',state:'running',speculative:false,startedAt:new Date().toISOString()}],speculative:false,originTriggerId:'original',createdAt:new Date().toISOString()});return {runtime,home,seen,ticketId,sessionId,ctx:{role:'worker',sessionId,ticketId}};}
async function close(f){await f.runtime.jobsSettled();await f.runtime.finish();rmSync(f.home,{recursive:true,force:true});}
{
 const f=make(),{runtime:r,sessionId,ticketId,ctx}=f;let release;const barrier=new Promise(x=>release=x); r.harness.enqueue(sessionId,()=>barrier); const job=r.store.createJob({sessionId,ticketId,name:'queued'});r.harness.scheduleJob(job);await delay(20);const before={job:r.store.getJob(job.id),pending:!!r.store.getDoc('job_completion',job.id)};const stopped=await r.tools.invoke({id:'stop',name:'stop_job',args:{jobId:job.id}},ctx);release();await r.jobsSettled();results.queuedStop={before,toolResult:stopped,after:r.store.getJob(job.id),callbackExecuted:f.seen.some(p=>p.startsWith('JOB_DONE'))};await close(f);
}
{
 const f=make(),{runtime:r,sessionId,ticketId,ctx}=f;const job=r.store.createJob({sessionId,ticketId,name:'pending-stopped'});r.store.putDoc('job_completion',job.id,{prompt:'JOB_DONE\nrestored-stopped'});r.store.completeJob(job.id,'stopped');r.harness.scheduleJob(job);await r.jobsSettled();results.persistedStoppedPending={rowStatus:r.store.getJob(job.id).status,callbackExecuted:f.seen.some(p=>p.includes('restored-stopped'))};await close(f);
}
{
 const f=make(),{runtime:r,sessionId,ticketId,ctx}=f;const team=r.teams.spawnTeam({parentSessionId:sessionId,ticketId,members:[{name:'alpha'}]});const jobId=team.members[0].jobId;await r.tools.invoke({id:'stop',name:'stop_job',args:{jobId}},ctx);const before={job:r.store.getJob(jobId).status,member:r.teams.getTeam(team.id).members[0].status};r.teams.completeTeam(team.id);results.teamStopMismatch={before,after:{job:r.store.getJob(jobId).status,member:r.teams.getTeam(team.id).members[0].status}};await close(f);
}
{
 const f=make(),{runtime:r,ticketId}=f;r.inboxEnabled=true;results.followup={};for(const [label,value] of [['nan',NaN],['past',Date.now()-1000],['tooSoon',Date.now()+1000],['valid',Date.now()+120000]]){try{results.followup[label]=r.scheduleFollowUp(ticketId,value,'audit');}catch(e){results.followup[label]={rejected:e.message};}}await close(f);
}
{
 const original=globalThis.fetch;results.openai={};try{for(const [label,args] of [['null','null'],['array','[]'],['string','"x"'],['duplicate','{}']]){globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{content:null,tool_calls:(label==='duplicate'?[1,2]:[1]).map(()=>({id:'same',function:{name:'bash',arguments:args}}))}}]}),{headers:{'content-type':'application/json'}});const out=await new HttpOpenAI('http://localhost/v1','fixture','fixture',1000).complete({role:'worker',messages:[],tools:[]});results.openai[label]=out.toolCalls;}}finally{globalThis.fetch=original;}
}
{
 const entries=[];let calls=0,steps=0;await runTurn({model:{name:'audit',complete:async()=>++steps===1?{toolCalls:[{id:'same',name:'probe',args:{}},{id:'same',name:'probe',args:{}}]}:{text:'done'}},tools:{memoryIndex:()=>undefined,spillContext:content=>({content}),specsFor:async()=>[{name:'probe',description:'audit',parameters:{type:'object'}}],invoke:async()=>{calls++;return {ok:true}}},journal:{history:()=>[],append:(_s,e)=>entries.push(e)},log:()=>{},metrics:{increment:()=>{},observeModelLatency:()=>{}},redact:s=>s,session:{id:'worker-audit',role:'worker'},prompt:'audit'});results.duplicateLoop={sideEffectCount:calls,resultEntries:entries.filter(e=>e.role==='tool').map(e=>e.toolCallId)};
}
{
 const f=make(),{runtime:r,sessionId,ticketId,ctx}=f;let release;const barrier=new Promise(x=>release=x); r.harness.enqueue(sessionId,()=>barrier); const team=r.teams.spawnTeam({parentSessionId:sessionId,ticketId,members:[{name:'alpha'}]});r.harness.scheduleJob({id:team.members[0].jobId,sessionId,ticketId});await delay(20);const pending=!!r.store.getDoc('job_completion',team.members[0].jobId);r.teams.completeTeam(team.id);release();await r.jobsSettled();results.queuedCompleteTeam={pendingBeforeComplete:pending,callbackExecuted:f.seen.some(p=>p.startsWith('TEAM_MEMBER_DONE'))};await close(f);
}
{
 const original=globalThis.fetch;results.anthropic={};try{for(const [label,input] of [['null',null],['array',[]],['string','x'],['duplicate',{}]]){globalThis.fetch=async()=>new Response(JSON.stringify({content:(label==='duplicate'?[1,2]:[1]).map(()=>({type:'tool_use',id:'same',name:'bash',input}))}),{headers:{'content-type':'application/json'}});const out=await new HttpAnthropic('http://localhost/v1','fixture','fixture',1000).complete({role:'worker',messages:[],tools:[]});results.anthropic[label]=out.toolCalls;}}finally{globalThis.fetch=original;}
}
originalLog(JSON.stringify(results,null,2));
