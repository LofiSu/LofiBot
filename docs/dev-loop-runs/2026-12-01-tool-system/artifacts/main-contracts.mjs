import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'
const repo=process.argv[2],mod=p=>import(pathToFileURL(path.join(repo,p)).href)
const {ToolRegistry}=await mod('src/harness/tools.ts'),{Store}=await mod('src/store/sqlite.ts')
const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-contracts-')),store=new Store(home)
let sideEffects=0,mcpCalls=0,failures=0
const tools=new ToolRegistry({store,ports:{router:{},worker:{},watchdog:{}},env:{bash:async()=>{sideEffects++;return{code:0,stdout:'',stderr:''}},writeFile:async()=>{sideEffects++;return'fixture'}},metrics:{increment(){}},redact:x=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{},mcp:{specs:async()=>[],invoke:async()=>{mcpCalls++;return{}},close:async()=>{}}})
const ctx={role:'worker',sessionId:'worker_a',ticketId:'ticket_a'},call=(name,args)=>tools.invoke({id:'contract-'+name,name,args},ctx)
const check=async(name,fn)=>{try{await fn();console.log('PASS',name)}catch(e){failures++;console.log('FAIL',name,':',e.message.split('\n')[0])}}
try{
 await check('invalid bash args rejected before executor',async()=>{const before=sideEffects;await assert.rejects(call('bash',{command:{bad:true}}));assert.equal(sideEffects,before)})
 await check('missing write body rejected before executor',async()=>{const before=sideEffects;await assert.rejects(call('write_file',{path:'existing.txt'}));assert.equal(sideEffects,before)})
 await check('foreign job cannot be stopped',async()=>{const job=store.createJob({sessionId:'worker_b',ticketId:'ticket_b',name:'foreign'});await assert.rejects(call('stop_job',{jobId:job.id}));assert.equal(store.getJob(job.id).status,'running')})
 await check('undiscovered MCP cannot reach server',async()=>{await assert.rejects(call('mcp__fixture__hidden',{}));assert.equal(mcpCalls,0)})
 await check('unconfigured team/publisher tools not advertised',async()=>{const names=(await tools.specsFor('worker')).map(t=>t.name);for(const name of ['spawn_team','team_status','complete_team','publish_feature_pr'])assert.ok(!names.includes(name),name+' advertised')})
 console.log(JSON.stringify({contracts:5,failed:failures,fixtureExecutorCalls:sideEffects,fixtureMcpCalls:mcpCalls}))
 process.exitCode=failures?1:0
}finally{store.close();fs.rmSync(home,{recursive:true,force:true})}
