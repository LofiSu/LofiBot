import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Outbox } from '../src/channels/outbox-adapter.ts'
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

  it('persists the restriction for a separate process without the opt-in environment', async () => {
    const runtime = open()
    await runtime.finish()
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { Runtime } from './src/runtime.ts'
      import { MockModel } from './src/harness/model.ts'
      const runtime = Runtime.create({ home: process.argv[1], model: new MockModel() })
      try {
        const tools = runtime.tools
        const specs = await tools.specsFor('worker', 'worker_fixture')
        if (runtime.restrictedToolPermissions && !specs.some(spec => spec.name === 'bash')) {
          console.log('persistent-policy-ok')
        }
      } finally {
        await runtime.finish()
      }
    `, runtime.home], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, LOFIBOT_TOOL_PERMISSIONS: '', NODE_NO_WARNINGS: '1' },
    })
    expect(output).toContain('persistent-policy-ok')
    const serve = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'serve', '--feishu'], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, LOFIBOT_HOME: runtime.home, LOFIBOT_TOOL_PERMISSIONS: '', NODE_NO_WARNINGS: '1' },
    })
    expect(serve.status).toBe(1)
    expect(serve.stderr).toContain('restricted tool permissions do not support resident channel delivery')
    expect(() => Runtime.create({
      home: runtime.home, model, env: { LOFIBOT_GITHUB_WEBHOOK_PORT: '8080' },
    })).toThrow('resident channel delivery')
  })

  it('stops an already-open default registry after another Runtime enables the restriction', async () => {
    const legacy = open({})
    const concurrent = Runtime.create({ home: legacy.home, model, env: restrictedEnv })
    runtimes.push(concurrent)
    await expect(legacy['tools'].specsFor('worker', worker.sessionId)).rejects.toThrow('tool permissions changed')
    await expect(legacy['tools'].invoke({ id: 'bash', name: 'bash', args: {} }, worker))
      .rejects.toThrow('tool permissions changed')
  })

  it('keeps a pre-existing Outbox from claiming external sends after restrictions are saved', async () => {
    const legacy = open({})
    const send = vi.fn(async () => ({ externalId: 'unexpected' }))
    const outbox = new Outbox(legacy.store, [{ channel: 'github', send }])
    legacy.store.enqueueOutbox({
      id: 'pending-send', replyId: 'reply-1', ticketId: 'ticket-1',
      channel: 'github', thread: 'issue:1', target: {}, text: 'pending summary',
      status: 'pending', createdAt: new Date().toISOString(),
    })
    runtimes.push(Runtime.create({ home: legacy.home, model, env: restrictedEnv }))
    await outbox.flush()
    expect(send).not.toHaveBeenCalled()
    expect(legacy.store.listOutbox('pending')).toEqual([
      expect.objectContaining({ id: 'pending-send' }),
    ])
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
