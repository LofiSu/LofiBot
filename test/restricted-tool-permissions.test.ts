import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveServeChannelConfigs, startServeChannels } from '../src/cli/channels.ts'
import { resolveImessageCliConfig } from '../src/cli/imessage.ts'
import { DEFAULT_CONNECTOR_CONFIG } from '../src/connectors/config.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { Runtime } from '../src/runtime.ts'
import { tempHome } from './fixtures.ts'
import { ScriptedModel } from './scripted-model.ts'

const homes: string[] = []
const runtimes: Runtime[] = []
const restrictedEnv = { LOFIBOT_TOOL_PERMISSIONS: 'restricted' }
const model = new ScriptedModel(() => ({ text: 'Done' }))
const worker = { role: 'worker' as const, sessionId: 'worker_ticket_1', ticketId: 'ticket_1' }
const router = { role: 'router' as const, sessionId: 'router:thread:fixture' }

function home(): string {
  const dir = tempHome()
  homes.push(dir)
  return dir
}

function open(env: NodeJS.ProcessEnv = restrictedEnv): Runtime {
  const runtime = Runtime.create({ home: home(), model, env })
  runtimes.push(runtime)
  return runtime
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.finish()))
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('restricted tool permissions', () => {
  it('filters the advertised tools and rejects direct credentials, Bash, and sends', async () => {
    const tools = open()['tools']
    const specs = await tools.specsFor(worker.role, worker.sessionId)
    expect(specs.map(spec => spec.name)).toContain('read_file')
    expect(specs.map(spec => spec.name)).not.toContain('bash')
    expect(specs.map(spec => spec.name)).not.toContain('publish_feature_pr')
    expect((await tools.specsFor(router.role, router.sessionId)).map(spec => spec.name)).not.toContain('reply_user')

    await expect(tools.invoke({ id: 'list', name: 'list_tasks', args: {} }, router)).resolves.toBeDefined()
    for (const name of ['bash', 'write_file', 'fill_credential', 'browser_fill', 'publish_feature_pr', 'delegate_agent', 'unclassified']) {
      await expect(tools.invoke({ id: name, name, args: {} }, worker)).rejects.toThrow('blocked by restricted tool permissions')
    }
    await expect(tools.invoke({ id: 'reply', name: 'reply_user', args: {} }, router)).rejects.toThrow('blocked')
    expect(await open({})['tools'].specsFor(worker.role, worker.sessionId))
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'bash' })]))
  })

  it('enforces the memory and MCP fast paths before dispatch', async () => {
    const runtime = open()
    const mcp = {
      specs: vi.fn(async () => []),
      invoke: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
    }
    const tools = new ToolRegistry({ ...runtime['tools']['deps'], mcp })
    const specs = await tools.specsFor(router.role, router.sessionId)
    const memory = specs.find(spec => spec.name === 'memory')
    expect(memory?.anthropicType).toBeUndefined()
    expect(memory?.parameters.properties?.command).toMatchObject({ enum: ['view'] })
    await expect(tools.specsFor(worker.role, worker.sessionId)).resolves.toBeDefined()
    expect(mcp.specs).not.toHaveBeenCalled()
    await expect(tools.invoke({ id: 'read', name: 'memory', args: { command: 'view', path: '/memories' } }, router))
      .resolves.toBeDefined()
    await expect(tools.invoke({ id: 'write', name: 'memory', args: { command: 'create', path: '/memories/fixture.md' } }, router))
      .rejects.toThrow('blocked')
    await expect(tools.invoke({ id: 'external', name: 'mcp__connector__read', args: {} }, worker))
      .rejects.toThrow('blocked')
    expect(mcp.invoke).not.toHaveBeenCalled()
  })

  it('refuses remote configuration before opening state and rejects late registration', () => {
    for (const extra of [{ LOFIBOT_REMOTE_MESH: '[]' }, { LOFIBOT_MESH_REQUIRED_CAPABILITIES: 'linux' }]) {
      const dir = home()
      expect(() => Runtime.create({ home: dir, model, env: { ...restrictedEnv, ...extra } })).toThrow('remote mesh')
      expect(fs.existsSync(path.join(dir, 'lofibot.db'))).toBe(false)
    }
    const { placement } = open()
    expect(() => placement.registerRemoteNode({
      id: 'remote', peerId: 'remote', url: 'http://127.0.0.1:1234', secret: 'fixture-key',
    })).toThrow('remote mesh registration is disabled')
    expect(placement.remote).toBeUndefined()
  })

  it('refuses resident messaging before channel adapters open', () => {
    expect(() => resolveServeChannelConfigs(['lofibot', 'serve', '--feishu'], restrictedEnv)).toThrow('resident channel delivery')
    const dir = home()
    expect(() => Runtime.create({
      home: dir, model, env: { ...restrictedEnv, LOFIBOT_GITHUB_WEBHOOK_PORT: '8080' },
    })).toThrow('resident channel delivery')
    expect(fs.existsSync(path.join(dir, 'lofibot.db'))).toBe(false)
    const createImessageApi = vi.fn()
    expect(() => startServeChannels({
      runtime: open(),
      imessage: resolveImessageCliConfig(['lofibot', 'serve', '--allow-any'], {}),
      createImessageApi,
    })).toThrow('resident channel delivery')
    expect(createImessageApi).not.toHaveBeenCalled()
  })

  it('refuses configured connectors and MCP servers before opening state', () => {
    const dir = home()
    expect(() => Runtime.create({
      home: dir, model, env: restrictedEnv, connectors: { ...DEFAULT_CONNECTOR_CONFIG, enabled: true },
    })).toThrow('do not support connectors')
    expect(() => Runtime.create({
      home: dir, model, env: restrictedEnv, mcpServers: [{ name: 'fixture', command: 'node' }],
    })).toThrow('do not support MCP servers')
    expect(fs.existsSync(path.join(dir, 'lofibot.db'))).toBe(false)
  })
})
