import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const repo=process.argv[2], require=createRequire(path.join(repo,'package.json'))
const mod=p=>import(pathToFileURL(path.join(repo,p)).href)
const {InMemorySpanExporter}=await import(pathToFileURL(require.resolve('@opentelemetry/sdk-trace')).href)
const {createAgentTracing}=await mod('src/harness/tracing.ts')
const {runTurn}=await mod('src/harness/loop.ts')
const {ToolRegistry}=await mod('src/harness/tools.ts')
const {SessionJournal}=await mod('src/harness/session.ts')
const {Store}=await mod('src/store/sqlite.ts')
const {Metrics}=await mod('src/metrics/metrics.ts')
const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-audit-trace-')),store=new Store(home),metrics=new Metrics(home)
const exporter=new InMemorySpanExporter(),tracing=createAgentTracing({LOFIBOT_TRACE_ENABLED:'1'},x=>x,exporter)
assert.ok(tracing,'locked SDK must initialize')
const tools=new ToolRegistry({store,metrics,ports:{router:{},worker:{},watchdog:{}},env:{bash:async()=>({code:1,stdout:'',stderr:'fixture failed'})},redact:x=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{}})
const journal=new SessionJournal(path.join(home,'sessions'),store,()=>{})
const run=async(id,complete,maxSteps)=>runTurn({model:{name:'fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete},tools,tracing,journal,metrics,redact:x=>x,log:()=>{},session:{role:'worker',id},prompt:'fixture',maxSteps})
try{
 await run('model_failed',async()=>{throw new Error('fixture model failure')})
 await tracing.flush()
 let spans=exporter.getFinishedSpans(),root=spans.find(s=>s.name==='agent.turn')
 assert.equal(root.status.code,1);assert.equal(spans.find(s=>s.name==='model.complete').status.code,2)
 console.log('BUG model throws: model ERROR=2, agent.turn OK=1, root output/outcome:',JSON.stringify(root.attributes))
 exporter.reset();let n=0
 await run('shell_failed',async()=>n++===0?{toolCalls:[{id:'shell',name:'bash',args:{command:'exit 1'}}]}:{text:'done'})
 await tracing.flush();spans=exporter.getFinishedSpans()
 const shell=spans.find(s=>s.name==='tool.invoke');assert.equal(shell.status.code,1);assert.equal(JSON.parse(shell.attributes['output.value']).code,1)
 console.log('BUG shell code1: tool span OK=1, output:',shell.attributes['output.value'])
 exporter.reset()
 await run('limit',async()=>({toolCalls:[{id:'list',name:'read_file',args:{path:'fixture'}}]}),1)
 await tracing.flush();root=exporter.getFinishedSpans().find(s=>s.name==='agent.turn')
 console.log('GAP maxSteps reached: root OK with no explicit outcome:',JSON.stringify(root.attributes))
 const ts=await import(pathToFileURL(require.resolve('typescript')).href)
 const source=fs.readFileSync(path.join(repo,'src/harness/tracing.ts'),'utf8')+'\nexport { capture };'
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText
 const {capture}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'))
 for(const size of [4,500]){
  const input={role:'worker',messages:Array.from({length:64},()=>({role:'user',content:'x'.repeat(size)})),tools:Array.from({length:20},(_,i)=>({name:'tool_'+i,description:'fixture',parameters:{type:'object'}}))}
  const out=capture(input,x=>x),kept=input.tools.filter(t=>out.includes('"'+t.name+'"')).length
  assert.ok(kept<20);console.log('BUG trace capture tool names retained:',JSON.stringify({messageChars:size,retained:kept,total:20,wholeObjectPreview:!!JSON.parse(out).preview}))
 }
 console.log('Real locked OpenTelemetry SDK + InMemorySpanExporter used. No external collector/model/shell required.')
}finally{await tracing.shutdown();store.close();fs.rmSync(home,{recursive:true,force:true})}
