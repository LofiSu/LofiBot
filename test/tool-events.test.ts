import { describe, expect, it } from 'vitest'
import { emitToolEvent, withToolEvents, type ToolProgressEvent } from '../src/harness/tool-events.ts'
const id='01234567-89ab-4cde-8fab-0123456789ab'
const start={version:1,executionId:id,toolName:'read_file',ticketId:'ticket_a',phase:'start',outcome:'running'}
describe('tool progress observation',()=>{
 it('emits only bounded versioned identity and outcome fields',async()=>{
  const seen:ToolProgressEvent[]=[]
  await withToolEvents(e=>seen.push(e),async()=>{emitToolEvent({...start,args:{secret:'never-export'},result:'private output',error:'private exception'})})
  expect(seen).toEqual([start]);expect(JSON.stringify(seen)).not.toContain('private');expect(JSON.stringify(seen)).not.toContain('secret')
 })
 it('rejects invalid phases, mismatched outcomes, unbounded fields and credential-shaped labels',async()=>{
  const seen:ToolProgressEvent[]=[]
  await withToolEvents(e=>seen.push(e),async()=>{
   for(const value of [{...start,version:2},{...start,phase:'anything'},{...start,outcome:'succeeded'},{...start,toolName:'x'.repeat(65)},{...start,executionId:'x'.repeat(200)},{...start,toolName:'ghp_'+'x'.repeat(30)}])emitToolEvent(value)
  })
  expect(seen).toEqual([])
 })
 it('isolates simultaneous asynchronous scopes',async()=>{
  const a:ToolProgressEvent[]=[],b:ToolProgressEvent[]=[]
  let release!:()=>void;const barrier=new Promise<void>(r=>{release=r})
  await Promise.all([
   withToolEvents(e=>a.push(e),async()=>{await barrier;emitToolEvent(start)}),
   withToolEvents(e=>b.push(e),async()=>{emitToolEvent({...start,ticketId:'ticket_b'});release()}),
  ])
  expect(a.map(e=>e.ticketId)).toEqual(['ticket_a']);expect(b.map(e=>e.ticketId)).toEqual(['ticket_b'])
 })
 it('does not emit after the scope ends or let an observer failure break execution',async()=>{
  const seen:ToolProgressEvent[]=[];let release!:()=>void;let late=Promise.resolve()
  const barrier=new Promise<void>(r=>{release=r})
  await withToolEvents(e=>seen.push(e),async()=>{late=barrier.then(()=>emitToolEvent(start))})
  release();await late;emitToolEvent(start);expect(seen).toEqual([])
  await expect(withToolEvents(()=>{throw new Error('observer failed')},async()=>{emitToolEvent(start);return 'execution result'})).resolves.toBe('execution result')
 })
})
it('isolates an asynchronous observer rejection from the tool operation',async()=>{
 await expect(withToolEvents(async()=>{throw new Error('async observer failed')},async()=>{emitToolEvent(start);await Promise.resolve();return 'safe'})).resolves.toBe('safe')
 await new Promise(resolve=>setImmediate(resolve))
})
