import fs from 'node:fs'
import {afterEach,expect,it,vi} from 'vitest'
import {Runtime} from '../src/runtime.ts'
import {Store} from '../src/store/sqlite.ts'
import {ScriptedModel} from './scripted-model.ts'
import {tempHome} from './fixtures.ts'
const homes:string[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const home of homes.splice(0))fs.rmSync(home,{recursive:true,force:true})})
it('reconciles only orphaned running tool receipts to unknown without replaying effects',async()=>{
 const home=tempHome();homes.push(home);const store=new Store(home),pid=2147483000
 store.putDoc('tool_execution','orphan',{version:1,executionId:'orphan',outcome:'running',processId:pid,tool:'bash',sessionId:'worker_owner',ticketId:'owner',callId:'call-original',turnId:'turn-original'})
 store.putDoc('tool_execution','active',{version:1,executionId:'active',outcome:'running',processId:process.pid,tool:'bash'})
 store.putDoc('tool_execution','done',{version:1,executionId:'done',outcome:'succeeded',processId:pid})
 store.close();const kill=process.kill.bind(process)
 vi.spyOn(process,'kill').mockImplementation((id,signal)=>{if(id===pid)throw Object.assign(new Error('gone'),{code:'ESRCH'});return kill(id,signal)})
 const complete=vi.fn(()=>({text:'must not replay'})),runtime=Runtime.create({home,model:new ScriptedModel(complete),env:{LOFIBOT_AUTO_DREAM:'0'}})
 try {
  expect(runtime.store.getDoc('tool_execution','orphan')).toMatchObject({outcome:'unknown',errorCode:'INTERRUPTED_EXECUTION',callId:'call-original',turnId:'turn-original'})
  expect(runtime.store.getDoc('tool_execution','active')).toMatchObject({outcome:'running'})
  expect(runtime.store.getDoc('tool_execution','done')).toMatchObject({outcome:'succeeded'})
  expect(complete).not.toHaveBeenCalled()
 }finally{await runtime.finish()}
})
