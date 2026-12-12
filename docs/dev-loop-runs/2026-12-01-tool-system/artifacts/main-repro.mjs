import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
const repo = process.argv[2]
const mod = p => import(pathToFileURL(path.join(repo, p)).href)
const { ToolRegistry } = await mod('src/harness/tools.ts')
const { Store } = await mod('src/store/sqlite.ts')
const { HttpOpenAI } = await mod('src/harness/model.ts')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-audit-main-'))
const store = new Store(home)
const actual = []
const registry = new ToolRegistry({
 store, ports: {router:{},worker:{},watchdog:{}},
 env:{ bash:async (...args)=> {actual.push(args);return {code:0,stdout:'',stderr:''}}, writeFile:async(...args)=>{actual.push(args);return 'fixture'} },
 metrics:{increment(){}},redact:x=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{},
 mcp:{ specs:async()=>[],invoke:async name=>({executed:name}),close:async()=>{} }
})
const session={role:'worker',sessionId:'worker_attacker',ticketId:'ticket_attacker'}
const call=(name,args)=>registry.invoke({id:'call-'+name,name,args},session)
try {
 const visible=(await registry.specsFor('worker')).map(t=>t.name)
 const missing=['spawn_team','team_status','complete_team','publish_feature_pr'].filter(t=>visible.includes(t))
 assert.equal(missing.length,4); console.log('BUG unavailable tools advertised:',JSON.stringify(missing))
 await call('bash',{command:{oops:true}})
 assert.equal(actual.at(-1)[1],'[object Object]');console.log('BUG wrong bash argument reached executor:',JSON.stringify(actual.at(-1)))
 await call('write_file',{path:'existing.txt'})
 assert.equal(actual.at(-1)[2],'');console.log('BUG missing write body reaches executor as empty string:',JSON.stringify(actual.at(-1)))
 const job=store.createJob({sessionId:'worker_foreign',ticketId:'ticket_foreign',name:'foreign'})
 console.log('BUG foreign job stop:',JSON.stringify(await call('stop_job',{jobId:job.id})),store.getJob(job.id).status)
 assert.equal(store.getJob(job.id).status,'stopped')
 const absent=await call('stop_job',{jobId:'missing-job'});assert.equal(absent.status,'stopped');console.log('BUG nonexistent job stop reports:',JSON.stringify(absent))
 const hidden=await call('mcp__fake__not_listed',{});assert.equal(hidden.executed,'mcp__fake__not_listed');console.log('BUG undiscovered MCP forwarded:',JSON.stringify(hidden))
 console.log('BUG create_worker no launch:',JSON.stringify(await registry.invoke({id:'create',name:'create_worker',args:{title:'work'}},{role:'router',sessionId:'router'})))
 console.log('BUG absent nudge callback reports:',JSON.stringify(await registry.invoke({id:'nudge',name:'nudge_worker',args:{ticketId:'missing'}},{role:'watchdog',sessionId:'watchdog'})))
 const fetchBefore=globalThis.fetch
 const model=new HttpOpenAI('http://fixture.invalid','fixture-key','fixture-model')
 try {
  for(const value of ['null','[]','"text"','42']){
   globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'id',function:{name:'bash',arguments:value}}]}}]}),{headers:{'content-type':'application/json'}})
   const out=await model.complete({role:'worker',messages:[],tools:[]})
   assert.equal(out.toolCalls.length,1); console.log('BUG OpenAI accepts non-object args:',value,JSON.stringify(out.toolCalls))
  }
  globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'same',function:{name:'bash',arguments:'{}'}},{id:'same',function:{name:'bash',arguments:'{}'}}]}}]}))
  const out=await model.complete({role:'worker',messages:[],tools:[]});assert.equal(out.toolCalls.length,2);console.log('BUG OpenAI accepts duplicate call IDs:',JSON.stringify(out.toolCalls))
 } finally {globalThis.fetch=fetchBefore}
 console.log('Audit assertions verified; no production shell/model/MCP/network operation performed.')
}finally{store.close();fs.rmSync(home,{recursive:true,force:true})}
