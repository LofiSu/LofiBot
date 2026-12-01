import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/harness/tools.ts'
import { Store } from '../src/store/sqlite.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { RolePorts, EnvPort } from '../src/shared/ports.ts'
import { SessionMemory } from '../src/memory/tools.ts'
const homes: string[] = []
const stores: Store[] = []
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const p of homes.splice(0)) fs.rmSync(p,{recursive:true,force:true}) })
function fixture() {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-tool-validation-'));homes.push(home)
 const store=new Store(home);stores.push(store)
 const bash=vi.fn(async()=>({code:0,stdout:'',stderr:''})), writeFile=vi.fn(async()=> 'fixture')
 const mcp={specs:vi.fn(async()=>[{name:'mcp__fixture__echo',description:'echo',parameters:{type:'object' as const,required:['value'],properties:{value:{type:'string'}},additionalProperties:false}}]),invoke:vi.fn(async()=>({ok:true})),close:async()=>{}}
 const tools=new ToolRegistry({store,ports:{} as RolePorts,env:{bash,writeFile} as unknown as EnvPort,memory:new SessionMemory(store,x=>x),metrics:new Metrics(home),redact:x=>x,log:()=>{},scheduleJob:()=>{},routerTurn:async()=>{},mcp})
 return {tools,store,bash,writeFile,mcp}
}
const ctx={role:'worker' as const,sessionId:'worker_fixture',ticketId:'fixture'}
it.each([{command:{secret:'must-not-leak'}},{},{command:'echo safe',extra:true}])('rejects invalid bash input before execution: %j',async args=>{
 const f=fixture();await expect(f.tools.invoke({id:'bad',name:'bash',args},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/);expect(f.bash).not.toHaveBeenCalled()
})
it('requires file body rather than implicitly truncating a file',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'write',name:'write_file',args:{path:'existing.txt'}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/);expect(f.writeFile).not.toHaveBeenCalled()
})
it('validates discovered MCP args and refuses undiscovered names',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'m1',name:'mcp__fixture__echo',args:{value:3}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/)
 await expect(f.tools.invoke({id:'m2',name:'mcp__fixture__hidden',args:{}},ctx)).rejects.toThrow(/not available/);expect(f.mcp.invoke).not.toHaveBeenCalled()
})
it('validates memory args at the same boundary',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'mem',name:'memory',args:{command:'view',path:7}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/)
})
it('does not advertise dependency-free team or publishing capabilities',async()=>{
 const f=fixture();const names=(await f.tools.specsFor('worker',ctx.sessionId)).map(t=>t.name)
 for(const name of ['spawn_team','team_status','complete_team','publish_feature_pr'])expect(names).not.toContain(name)
})
it('does not advertise note-only create_worker',async()=>{
 const f=fixture();expect((await f.tools.specsFor('router')).map(t=>t.name)).not.toContain('create_worker')
})
it('keeps actual valid shell and file arguments unchanged',async()=>{
 const f=fixture();await f.tools.invoke({id:'good',name:'bash',args:{command:'echo safe'}},ctx);expect(f.bash).toHaveBeenCalledWith(ctx.sessionId,'echo safe',{isolated:false})
 await f.tools.invoke({id:'write',name:'write_file',args:{path:'empty.txt',body:''}},ctx);expect(f.writeFile).toHaveBeenCalled()
})
it('rejects unsupported MCP schema before the external executor is reached',async()=>{
 const f=fixture();f.mcp.specs.mockResolvedValue([{name:'mcp__fixture__echo',description:'bad ref',parameters:{type:'object',required:[],properties:{value:{$ref:'https://fixture.invalid/schema'}},additionalProperties:false}}] as never)
 await expect(f.tools.invoke({id:'ref',name:'mcp__fixture__echo',args:{value:'x'}},ctx)).rejects.toThrow(/SCHEMA_UNSUPPORTED/);expect(f.mcp.invoke).not.toHaveBeenCalled()
})
it('rejects invalid nested approval intent before publisher preparation',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'approval',name:'request_approval',args:{publish:{title:'safe',unexpected:'must-not-leak'}}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/)
})
it('requires integral nonnegative recall offsets',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'recall',name:'read_object',args:{id:'fixture',offset:-1.5}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/)
})
it('does not echo secret field names or values in schema errors',async()=>{
 const f=fixture();try{await f.tools.invoke({id:'secret',name:'bash',args:{command:42,'secret-field-value':'must-not-leak'}},ctx);expect.fail('expected rejection')}catch(error){expect(String(error)).toContain('INVALID_ARGUMENTS');expect(String(error)).not.toContain('secret-field-value');expect(String(error)).not.toContain('must-not-leak')}
})
it('rejects empty shell command at validation boundary',async()=>{
 const f=fixture();await expect(f.tools.invoke({id:'blank',name:'bash',args:{command:''}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/);expect(f.bash).not.toHaveBeenCalled()
})
it.each([null,[],42,'secret-value'])('rejects malformed envelope args before permission-specific access',async args=>{
 const f=fixture();await expect(f.tools.invoke({id:'bad-envelope',name:'bash',args:args as never},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/);expect(f.bash).not.toHaveBeenCalled()
})
it('rechecks current permissions after asynchronous discovery and before handler execution',async()=>{
 const f=fixture();let revoked=false
 const tools=new ToolRegistry({...f.tools['deps'],assertCurrentToolPermissions:()=>{if(revoked)throw new Error('policy revoked')},mcp:{...f.mcp,specs:async()=>{revoked=true;return []}}})
 await expect(tools.invoke({id:'revoke',name:'bash',args:{command:'echo safe'}},ctx)).rejects.toThrow('policy revoked');expect(f.bash).not.toHaveBeenCalled()
})
it('preserves the new scoped context-entry capability with its strict contract',async()=>{
 const f=fixture();const readContextEntry=vi.fn(async()=>({text:'context'}))
 const tools=new ToolRegistry({...f.tools['deps'],readContextEntry})
 await expect(tools.invoke({id:'context',name:'read_context_entry',args:{entryId:'fixture',offset:0}},ctx)).resolves.toBeDefined()
 await expect(tools.invoke({id:'context-bad',name:'read_context_entry',args:{entryId:'fixture',offset:-1}},ctx)).rejects.toThrow(/INVALID_ARGUMENTS/)
 expect(readContextEntry).toHaveBeenCalledTimes(1)
})
it('allows legitimate MCP parameter names that match schema keywords',async()=>{
 const f=fixture();f.mcp.specs.mockResolvedValue([{name:'mcp__fixture__echo',description:'search',parameters:{type:'object',required:['pattern','$ref'],properties:{pattern:{type:'string'},$ref:{type:'string'}},additionalProperties:false}}] as never)
 await expect(f.tools.invoke({id:'schema-keys',name:'mcp__fixture__echo',args:{pattern:'search-text',$ref:'reference-name'}},ctx)).resolves.toEqual({ok:true});expect(f.mcp.invoke).toHaveBeenCalledTimes(1)
})
it('releases compiler-owned schemas when application cache entries churn',async()=>{
 const {Ajv}=await import('ajv')
 const {validateToolInput}=await import('../src/harness/tools/validation.ts')
 const compile=vi.spyOn(Ajv.prototype,'compile'),remove=vi.spyOn(Ajv.prototype,'removeSchema')
 try {
  for(let n=0;n<300;n++)validateToolInput({name:'cache',description:'fixture',parameters:{type:'object',properties:{value:{type:'integer',minimum:n}},required:['value'],additionalProperties:false}},{value:n})
  expect(compile).toHaveBeenCalledTimes(300)
  expect(remove).toHaveBeenCalledTimes(300)
  for(const [schema] of compile.mock.calls)expect(remove).toHaveBeenCalledWith(schema)
  validateToolInput({name:'cache',description:'fixture',parameters:{type:'object',properties:{value:{type:'integer',minimum:0}},required:['value'],additionalProperties:false}},{value:0})
  expect(compile).toHaveBeenCalledTimes(301)
  expect(remove).toHaveBeenCalledTimes(301)
 } finally {compile.mockRestore();remove.mockRestore()}
})
it('rejects executable schema regex inside draft7 dependencies without rejecting property dependencies',async()=>{
 const f=fixture();f.mcp.specs.mockResolvedValue([{name:'mcp__fixture__echo',description:'dependency schema',parameters:{type:'object',properties:{trigger:{type:'string'},value:{type:'string'}},dependencies:{trigger:{properties:{value:{type:'string',pattern:'^ok$'}}}}}}] as never)
 await expect(f.tools.invoke({id:'regex',name:'mcp__fixture__echo',args:{trigger:'yes',value:'ok'}},ctx)).rejects.toThrow(/SCHEMA_UNSUPPORTED/);expect(f.mcp.invoke).not.toHaveBeenCalled()
 f.mcp.specs.mockResolvedValue([{name:'mcp__fixture__echo',description:'property dependency',parameters:{type:'object',properties:{trigger:{type:'string'},pattern:{type:'string'}},dependencies:{trigger:['pattern']}}}] as never)
 await expect(f.tools.invoke({id:'property',name:'mcp__fixture__echo',args:{trigger:'yes',pattern:'text'}},ctx)).resolves.toEqual({ok:true})
})
it('does not advertise a schema that the execution boundary cannot support',async()=>{
 const f=fixture();f.mcp.specs.mockResolvedValue([{name:'mcp__fixture__echo',description:'regex',parameters:{type:'object',properties:{value:{type:'string',pattern:'^safe$'}}}}] as never)
 expect((await f.tools.specsFor('worker',ctx.sessionId)).map(t=>t.name)).not.toContain('mcp__fixture__echo')
 const entry=(await f.tools.catalogFor('worker',ctx.sessionId)).entries().find(t=>t.name==='mcp__fixture__echo');expect(entry?.availability).toBe('unsupported')
})
