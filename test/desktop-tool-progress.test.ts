import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { chatTurn } from '../src/cli/desktop-chat.ts'
import { emitToolEvent, type ToolProgressEvent } from '../src/harness/tool-events.ts'
import { MockModel } from '../src/harness/model.ts'
import { Runtime } from '../src/runtime.ts'
const runtimes:Runtime[]=[];const homes:string[]=[]
afterEach(async()=>{vi.restoreAllMocks();await Promise.all(runtimes.splice(0).map(r=>r.finish()));for(const h of homes.splice(0))fs.rmSync(h,{recursive:true,force:true})})
function fixture(){const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-tool-progress-'));homes.push(home);const runtime=Runtime.create({home,model:new MockModel(),env:{}});runtimes.push(runtime);return runtime}
function ticket(runtime:Runtime,id:string,thread:string,triggerId:string){runtime.store.putDoc('ticket',id,{id,originTriggerId:triggerId,inputs:[],channels:[{source:'cli',thread,address:{desktop:'1'}}]})}
function reply(runtime:Runtime,ticketId:string){runtime.store.addReply({id:'reply_progress',ticketId,channel:'cli',purpose:'result',status:'sent',text:'Done',createdAt:new Date().toISOString()});runtime.store.markDesktopReplySent('reply_progress','desktop-test')}
interface Frame{type:string;text:string;toolEvent?:ToolProgressEvent}
const record=(frames:Frame[])=>(type:string,text:string,_previewId?:string,_replyId?:string,toolEvent?:ToolProgressEvent)=>{frames.push({type,text,...(toolEvent?{toolEvent}:{})})}
it('shows versioned tool start/result through compatible status frames only for the actual chat ticket',async()=>{
 const runtime=fixture(),frames:Frame[]=[],executionId=randomUUID()
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  ticket(runtime,'ticket_current','desktop-test',trigger.id);ticket(runtime,'ticket_foreign','desktop-other',trigger.id)
  emitToolEvent({version:1,executionId,toolName:'read_file',ticketId:'ticket_current',phase:'start',outcome:'running',args:'PRIVATE_ARGS'})
  emitToolEvent({version:1,executionId:randomUUID(),toolName:'bash',ticketId:'ticket_foreign',phase:'start',outcome:'running'})
  emitToolEvent({version:1,executionId,toolName:'read_file',ticketId:'ticket_current',phase:'result',outcome:'succeeded',result:'PRIVATE_RESULT'})
  reply(runtime,'ticket_current');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Read a file',record(frames))
 const progress=frames.filter(f=>f.toolEvent)
 expect(progress.map(f=>[f.type,f.text,f.toolEvent?.phase])).toEqual([['status','read_file: started','start'],['status','read_file: completed','result']])
 expect(JSON.stringify(frames)).not.toContain('PRIVATE_');expect(JSON.stringify(progress)).not.toContain('ticket_foreign')
})
it('reports approval holds without copying approval questions or arguments',async()=>{
 const runtime=fixture(),frames:Frame[]=[]
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  ticket(runtime,'ticket_current','desktop-test',trigger.id)
  emitToolEvent({version:1,executionId:randomUUID(),toolName:'request_approval',ticketId:'ticket_current',phase:'hold',outcome:'approval_wait',question:'PRIVATE_QUESTION'})
  reply(runtime,'ticket_current');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Check something',record(frames))
 expect(frames).toContainEqual({type:'status',text:'request_approval: needs approval',toolEvent:expect.objectContaining({version:1,phase:'hold',outcome:'approval_wait'})})
 expect(JSON.stringify(frames)).not.toContain('PRIVATE_QUESTION')
})
it('bounds progress frames and explicitly points to saved receipts when the limit is reached',async()=>{
 const runtime=fixture(),frames:Frame[]=[]
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  ticket(runtime,'ticket_current','desktop-test',trigger.id)
  for(let i=0;i<400;i++)emitToolEvent({version:1,executionId:randomUUID(),toolName:'read_file',ticketId:'ticket_current',phase:'start',outcome:'running'})
  reply(runtime,'ticket_current');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Check many files',record(frames))
 expect(frames.filter(f=>f.toolEvent)).toHaveLength(256)
 expect(frames.some(f=>f.type==='status'&&f.text.includes('progress limit'))).toBe(true)
})
it('catches completed resident work through bounded receipts and suppresses foreign or old receipts',async()=>{
 const runtime=fixture(),frames:Frame[]=[],executionId=randomUUID();let receipts:unknown[]=[]
 const readProgress=vi.fn(()=>receipts)
 Object.defineProperty(runtime.store,'listToolExecutionProgress',{configurable:true,value:readProgress})
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  ticket(runtime,'ticket_current','desktop-test',trigger.id);ticket(runtime,'ticket_foreign','desktop-other',trigger.id)
  receipts=[{executionId,tool:'read_file',ticketId:'ticket_current',outcome:'succeeded',startedAt:new Date().toISOString()},
   {executionId:randomUUID(),tool:'bash',ticketId:'ticket_foreign',outcome:'succeeded',startedAt:new Date().toISOString()},
   {executionId:randomUUID(),tool:'write_file',ticketId:'ticket_current',outcome:'succeeded',startedAt:'2000-01-01T00:00:00.000Z'}]
  reply(runtime,'ticket_current');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Resident work',record(frames))
 expect(frames.filter(f=>f.toolEvent).map(f=>f.text)).toEqual(['read_file: completed'])
 expect(readProgress).toHaveBeenCalledWith('ticket_current',expect.any(String),100)
})
it('hides speculative and mixed-conversation ticket progress',async()=>{
 const runtime=fixture(),frames:Frame[]=[]
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{
  ticket(runtime,'ticket_current','desktop-test',trigger.id)
  runtime.store.putDoc('ticket','ticket_speculative',{id:'ticket_speculative',speculative:true,originTriggerId:trigger.id,inputs:[],channels:[{source:'cli',thread:'desktop-test',address:{desktop:'1'}}]})
  runtime.store.putDoc('ticket','ticket_mixed',{id:'ticket_mixed',originTriggerId:trigger.id,inputs:[],channels:[{source:'cli',thread:'desktop-test',address:{desktop:'1'}},{source:'cli',thread:'desktop-other',address:{desktop:'1'}}]})
  for(const ticketId of ['ticket_speculative','ticket_mixed'])emitToolEvent({version:1,executionId:randomUUID(),toolName:'read_file',ticketId,phase:'start',outcome:'running'})
  reply(runtime,'ticket_current');return 'stored'
 })
 await chatTurn(runtime,'desktop-test','Check something',record(frames))
 expect(frames.filter(f=>f.toolEvent)).toEqual([])
})
it('keeps reply delivery working when optional progress receipt reads fail',async()=>{
 const runtime=fixture(),frames:Frame[]=[]
 Object.defineProperty(runtime.store,'listToolExecutionProgress',{configurable:true,value:()=>{throw new Error('PRIVATE_RECEIPT_ERROR')}})
 vi.spyOn(runtime,'submitInboxTrigger').mockImplementation(async trigger=>{ticket(runtime,'ticket_current','desktop-test',trigger.id);reply(runtime,'ticket_current');return 'stored'})
 await chatTurn(runtime,'desktop-test','Do the work',record(frames))
 expect(frames.at(-1)).toEqual({type:'reply',text:'Done'})
 expect(frames.some(f=>f.type==='status'&&f.text.includes('Tool progress unavailable'))).toBe(true)
 expect(JSON.stringify(frames)).not.toContain('PRIVATE_RECEIPT_ERROR')
})
