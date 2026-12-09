import {expect,it} from 'vitest'
import {ToolRegistry} from '../src/harness/tools.ts'
import {Runtime} from '../src/runtime.ts'
import {ScriptedModel} from './scripted-model.ts'
import {tempHome} from './fixtures.ts'
import fs from 'node:fs'
it('advertises conservative execution guarantees from the same catalog used for calls',async()=>{
 const home=tempHome(),runtime=Runtime.create({home,model:new ScriptedModel(()=>({text:'done'}))})
 try {
  const registry=runtime['tools'] as ToolRegistry
  const catalog=await registry.catalogFor('worker','worker_fixture')
  expect(catalog.resolve('read_file').execution).toEqual({effect:'read',supportsAbort:false,idempotency:'repeatable'})
  expect(catalog.resolve('bash').execution).toEqual({effect:'unknown',supportsAbort:false,idempotency:'none'})
  expect(catalog.resolve('write_file').execution).toMatchObject({effect:'local_write',idempotency:'none'})
  expect((await registry.specsFor('worker','worker_fixture')).find(tool=>tool.name==='bash')?.execution).toEqual(catalog.resolve('bash').execution)
 } finally {await runtime.finish();fs.rmSync(home,{recursive:true,force:true})}
})
