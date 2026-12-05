import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bindRolePorts } from '../src/core/role-ports.ts'
import { LocalEnv } from '../src/env/local-env.ts'
import type { McpToolSourceLike } from '../src/harness/mcp.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import type { Runtime } from '../src/runtime.ts'
import { freshRuntime, shutdown } from './fixtures.ts'

let runtime: Runtime | undefined

afterEach(async () => {
  if (runtime) await shutdown(runtime)
  runtime = undefined
})

function registry(mcp: McpToolSourceLike): ToolRegistry {
  if (!runtime) throw new Error('runtime not created')
  return new ToolRegistry({
    store: runtime.store,
    ports: bindRolePorts(runtime.engine),
    env: new LocalEnv(path.join(runtime.home, 'workspaces')),
    metrics: runtime.metrics,
    redact: text => text,
    log: () => {},
    scheduleJob: () => {},
    routerTurn: async () => {},
    mcp,
  })
}

describe('ToolRegistry with an MCP source', () => {
  it('exposes namespaced MCP tools to workers only and routes their calls', async () => {
    runtime = freshRuntime()
    let closed = false
    const stub: McpToolSourceLike = {
      specs: async () => [{
        name: 'mcp__fake__echo',
        description: 'echo',
        parameters: { type: 'object' as const },
      }],
      invoke: async (name: string, args: Record<string, unknown>) => ({ name, args }),
      close: async () => { closed = true },
    }
    const tools = registry(stub)

    expect((await tools.specsFor('worker')).some(tool => tool.name === 'mcp__fake__echo')).toBe(true)
    expect((await tools.specsFor('router')).some(tool => tool.name.startsWith('mcp__'))).toBe(false)

    await expect(tools.invoke(
      { id: '1', name: 'mcp__fake__echo', args: { text: 'hi' } },
      { sessionId: 's', role: 'worker' },
    )).resolves.toEqual({ name: 'mcp__fake__echo', args: { text: 'hi' } })

    await tools.close()
    expect(closed).toBe(true)
  })

  it('refuses MCP tool calls from the router role', async () => {
    runtime = freshRuntime()
    const tools = registry({
      specs: async () => [],
      invoke: async () => 'should not run',
      close: async () => {},
    })

    await expect(tools.invoke(
      { id: '2', name: 'mcp__fake__echo', args: {} },
      { sessionId: 'router', role: 'router' },
    )).rejects.toThrow(/not available to router/)
  })
})

it('binds a model turn to the atomic discovered MCP version and host artifact owner',async()=>{
  runtime = freshRuntime()
  const spec={name:'mcp__fake__echo',description:'fixture',parameters:{type:'object' as const}}
  let expected:string|undefined
  let actualOwner:unknown
  const tools=registry({specs:async()=>[spec],snapshot:async()=>({tools:[spec],version:'snapshot-one'}),
    invoke:async(_name,_args,version,owner)=>{expected=version;actualOwner=owner;if(version!=='snapshot-one')throw new Error('stale version');return{ok:true}},close:async()=>{}})
  const {runTurn}=await import('../src/harness/loop.ts')
  const {SessionJournal}=await import('../src/harness/session.ts')
  let step=0
  await runTurn({tools,model:{name:'fixture',classify:()=>({pass:true,strength:'explicit',reason:'fixture'}),complete:async()=>step++===0?{toolCalls:[{id:'bound-call',name:spec.name,args:{}}]}:{text:'done'}},
    journal:new SessionJournal(path.join(runtime.home,'snapshot-sessions'),runtime.store,()=>{}),metrics:runtime.metrics,redact:x=>x,log:()=>{},session:{id:'worker_snapshot',role:'worker',ticketId:'ticket_snapshot'},prompt:'fixture'})
  expect(expected).toBe('snapshot-one')
  expect(actualOwner).toEqual({sessionId:'worker_snapshot',ticketId:'ticket_snapshot'})
})
