import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { McpToolSource, mcpToolName } from '../src/harness/mcp.ts'

const fixture = fileURLToPath(new URL('./fixtures/named-mcp-server.mjs', import.meta.url))
const sources: McpToolSource[] = []
const homes: string[] = []
const longName = 'search.' + 'very-long-tool-name-'.repeat(8)
function setup(names: string[], server = 'fixture') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-mcp-names-'))
  homes.push(home)
  const logfile = path.join(home, 'protocol.jsonl'), logs: string[] = []
  const source = new McpToolSource([{ name: server, command: process.execPath, args: [fixture, logfile, JSON.stringify(names)], env: {}, timeoutMs: 1000 }], {
    log: line => logs.push(line), metrics: { increment() {} }, redact: text => text, spill: { put: () => 'spill' }, workspaceDir: home,
  })
  sources.push(source)
  return { source, logs, events: () => fs.existsSync(logfile) ? fs.readFileSync(logfile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}
afterEach(async () => {
  await Promise.all(sources.splice(0).map(source => source.close()))
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})
it('preserves compatible names and exposes bounded safe names for incompatible remote tools', async () => {
  const { source } = setup(['echo', longName, '搜索.工具', 'foo.bar'])
  const names = (await source.specs()).map(tool => tool.name)
  expect(names).toContain('mcp__fixture__echo')
  expect(names).toHaveLength(5)
  for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
  expect(new Set(names).size).toBe(5)
})
it('routes a discovered alias back to the exact original remote name and refuses guessed names', async () => {
  const { source, events } = setup([longName, 'echo'])
  const specs = await source.specs(), alias = mcpToolName('fixture', longName), version = source.catalogVersion()
  expect(specs.map(spec => spec.name)).toContain(alias)
  expect(alias).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
  await expect(source.invoke(alias, { value: 'fixture' }, version)).resolves.toBe(JSON.stringify({ name: longName, version: 1 }))
  await expect(source.invoke(`${alias}_guessed`, {}, version)).rejects.toThrow(/not configured|not discovered/)
  expect(events().filter(event => event.event === 'call')).toEqual([{ event: 'call', name: longName, args: { value: 'fixture' } }])
})
it('keeps alias identity stable across order and schema changes but rejects the old catalog version', async () => {
  const { source, events } = setup([longName])
  const before = await source.specs(), version = source.catalogVersion(), alias = mcpToolName('fixture', longName)
  await source.invoke('mcp__fixture__change', {}, version)
  await expect(source.invoke(alias, { value: 'stale' }, version)).rejects.toThrow(/stale/)
  const refreshed = await source.specs()
  expect(refreshed.map(spec => spec.name)).toEqual(before.map(spec => spec.name))
  expect(refreshed.find(spec => spec.name === alias)?.parameters.properties?.value).toEqual({ type: 'number' })
  await expect(source.invoke(alias, { value: 'stale' }, version)).rejects.toThrow(/stale/)
  await source.invoke(alias, { value: 1 }, source.catalogVersion())
  expect(events().filter(event => event.event === 'call').map(event => event.name)).toEqual(['change', longName])
})
it('does not publish or invoke ambiguous aliases that collide with a compatible remote name', async () => {
  const alias = mcpToolName('fixture', longName)
  const compatibleRemoteName = alias.slice('mcp__fixture__'.length)
  const { source, logs, events } = setup([longName, compatibleRemoteName])
  expect(await source.specs()).toEqual([])
  expect(logs.some(line => /collision|conflict/i.test(line))).toBe(true)
  await expect(source.invoke(alias, {})).rejects.toThrow(/not configured|not discovered/)
  expect(events().filter(event => event.event === 'call')).toEqual([])
})
it('makes full names compatible even for maximum-length server identifiers', async () => {
  const server = 'a'.repeat(32), { source } = setup([longName, 'b'.repeat(40)], server)
  for (const tool of await source.specs()) expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
})
it('returns tool definitions and their catalog version in a single snapshot', async () => {
  const { source, events } = setup([longName])
  const snapshot = await (source as McpToolSource & { snapshot(): Promise<{ tools: { name: string }[]; version: string }> }).snapshot()
  const alias = mcpToolName('fixture', longName)
  expect(snapshot.tools.map(tool => tool.name)).toContain(alias)
  await source.invoke('mcp__fixture__change', {}, snapshot.version)
  await source.specs()
  await expect(source.invoke(alias, { value: 'old-schema' }, snapshot.version)).rejects.toThrow(/stale/)
  expect(events().filter(event => event.event === 'call').map(event => event.name)).toEqual(['change'])
})

it('preserves the exact 64-character boundary and generates stable aliases independent of discovery order', async () => {
  const compatible = 'x'.repeat(50), incompatible = 'x'.repeat(51)
  const first = setup([compatible, incompatible, longName]), second = setup([longName, incompatible, compatible])
  const firstNames = (await first.source.specs()).map(tool => tool.name).sort()
  const secondNames = (await second.source.specs()).map(tool => tool.name).sort()
  expect(firstNames).toContain(`mcp__fixture__${compatible}`)
  expect(`mcp__fixture__${compatible}`).toHaveLength(64)
  expect(firstNames).not.toContain(`mcp__fixture__${incompatible}`)
  expect(secondNames).toEqual(firstNames)
})
it('does not make an empty remote method callable through a namespace-only alias', async () => {
  const { source, events } = setup([''])
  expect(await source.specs()).toEqual([])
  await expect(source.invoke('mcp__fixture__', {})).rejects.toThrow(/not configured|not discovered/)
  expect(events().filter(event => event.event === 'call')).toEqual([])
})
