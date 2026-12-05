import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { McpToolSource } from '../src/harness/mcp.ts'

const fixture = fileURLToPath(new URL('./fixtures/changing-mcp-server.mjs', import.meta.url))
const sources: McpToolSource[] = []
const homes: string[] = []
function setup(scenario = 'normal') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-mcp-discovery-'))
  homes.push(home)
  const log = path.join(home, 'protocol.jsonl')
  const source = new McpToolSource([{ name: 'fixture', command: process.execPath, args: [fixture, log, scenario], env: {}, timeoutMs: 1000 }], {
    log: () => {}, metrics: { increment() {} }, redact: text => text, spill: { put: () => 'spill' }, workspaceDir: home, listTimeoutMs: 500,
  })
  sources.push(source)
  return { source, events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}
afterEach(async () => {
  await Promise.all(sources.splice(0).map(source => source.close()))
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})
it('never sends undiscovered tools to a configured server', async () => {
  const { source, events } = setup()
  await source.specs()
  await expect(source.invoke('mcp__fixture__hidden', {})).rejects.toThrow(/not discovered/)
  expect(events().filter(event => event.event === 'call')).toHaveLength(0)
})
it('retries timed-out discovery instead of caching an empty list forever', async () => {
  const { source, events } = setup('slow-first-list')
  expect(await source.specs()).toEqual([])
  expect((await source.specs()).map(tool => tool.name)).toContain('mcp__fixture__echo')
  expect(events().filter(event => event.event === 'list')).toHaveLength(2)
})
it('invalidates callable tools immediately on list_changed and refreshes schema on specs', async () => {
  const { source } = setup()
  const before = await source.specs()
  expect(before[0].parameters.properties?.value).toEqual({ type: 'string' })
  await source.invoke('mcp__fixture__change', {})
  await expect(source.invoke('mcp__fixture__echo', { value: 'stale' })).rejects.toThrow(/stale|refresh/)
  const refreshed = await source.specs()
  expect(refreshed[0].parameters.properties?.value).toEqual({ type: 'number' })
})
