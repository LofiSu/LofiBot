import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
const cleanups:Array<()=>void>=[]
afterEach(()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0))cleanup()})
interface Progress{executionId:string;tool:string;ticketId:string;outcome:string;startedAt:string;finishedAt?:string}
interface Cursor{startedAt:string;executionId:string}
function fixture(){const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-progress-store-')),store=new Store(home);cleanups.push(()=>{store.close();fs.rmSync(home,{recursive:true,force:true})});return{store,home}}
const at='2026-01-01T00:00:00.000Z'
const id=(n:number)=>`00000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`
function receipt(store:Store,n:number,fields:Record<string,unknown>={}){store.putDoc('tool_execution',id(n),{version:1,executionId:id(n),tool:'read_file',ticketId:'ticket_own',outcome:'succeeded',startedAt:at,finishedAt:at,args:{secret:'PRIVATE_PROGRESS_ARGS'},result:'PRIVATE_PROGRESS_RESULT',...fields})}
function read(store:Store,ticket='ticket_own',since=at,limit=100,before?:Cursor){return (store as Store&{listToolExecutionProgress:(ticket:string,since:string,limit?:number,before?:Cursor)=>Progress[]}).listToolExecutionProgress(ticket,since,limit,before)}
it('projects only safe metadata for one ticket without parsing private receipt payloads in JavaScript',()=>{
 const {store}=fixture();receipt(store,1);receipt(store,2,{ticketId:'ticket_foreign'});receipt(store,3,{startedAt:'2025-01-01T00:00:00.000Z'})
 const parse=vi.spyOn(JSON,'parse').mockImplementation(()=>{throw new Error('full payload parsing is forbidden')})
 let rows:Progress[]
 try{rows=read(store)}finally{parse.mockRestore()}
 expect(rows).toEqual([{executionId:id(1),tool:'read_file',ticketId:'ticket_own',outcome:'succeeded',startedAt:at,finishedAt:at}])
 expect(JSON.stringify(rows)).not.toContain('PRIVATE_PROGRESS_')
})
it('caps SQL results at 100 and pages equal timestamps with a deterministic identity cursor',()=>{
 const {store}=fixture();for(let n=1;n<=125;n++)receipt(store,n)
 const first=read(store,'ticket_own',at,500)
 expect(first).toHaveLength(100);expect(first[0].executionId).toBe(id(125))
 const last=first.at(-1)!,second=read(store,'ticket_own',at,100,{startedAt:last.startedAt,executionId:last.executionId})
 expect(second).toHaveLength(25);expect(new Set([...first,...second].map(r=>r.executionId)).size).toBe(125)
 expect(read(store,'ticket_own',at,2)).toHaveLength(2)
})
it('skips invalid JSON and unsupported receipt outcomes without exposing private fields',()=>{
 const {store,home}=fixture();receipt(store,1);receipt(store,2,{outcome:'PRIVATE_UNCONTROLLED_TEXT'});receipt(store,3,{tool:'x'.repeat(1000)})
 const db=new DatabaseSync(path.join(home,'lofibot.db'))
 try{db.prepare('INSERT INTO documents(kind,id,payload) VALUES(?,?,?)').run('tool_execution',id(4),'{invalid json')}finally{db.close()}
 expect(read(store).map(r=>r.executionId)).toEqual([id(1)])
})
it('works with an existing read-only Store and refuses invalid cursor or limit input',()=>{
 const {store,home}=fixture();receipt(store,1);const readonly=Store.openReadOnly(home)
 try{expect(read(readonly)).toHaveLength(1)}finally{readonly.close()}
 expect(()=>read(store,'ticket_own','invalid')).toThrow(/progress/)
 for(const limit of [0,-1,1.5,NaN,Infinity])expect(()=>read(store,'ticket_own',at,limit)).toThrow(/progress/)
 expect(()=>read(store,'ticket_own',at,100,{startedAt:at,executionId:'invalid'})).toThrow(/progress/)
})
