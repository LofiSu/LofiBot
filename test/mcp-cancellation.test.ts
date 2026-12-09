import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { McpOutcomeUnknownError, McpToolSource } from '../src/harness/mcp.ts'

const fixture = fileURLToPath(new URL('./fixtures/changing-mcp-server.mjs', import.meta.url))
it('cancels at the host deadline but reports unknown when a server ignores cancellation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-mcp-cancel-'))
  const log = path.join(home, 'protocol.jsonl')
  const source = new McpToolSource([{ name: 'fixture', command: process.execPath, args: [fixture, log], env: {}, timeoutMs: 60 }], {
    log: () => {}, metrics: { increment() {} }, redact: text => text, spill: { put: () => 'spill' }, workspaceDir: home,
  })
  const events = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  try {
    await source.specs()
    const error = await source.invoke('mcp__fixture__delayed', {}).catch(error => error)
    expect(error).toMatchObject({ code: 'OUTCOME_UNKNOWN', status: 'unknown', retryable: false })
    // The old host race cancelled only after another 1000ms. Observe the real
    // protocol notification instead of assuming abort proves external rollback.
    await expect.poll(() => events().some(event => event.event === 'cancelled'), { timeout: 150 }).toBe(true)
    await expect.poll(() => events().some(event => event.event === 'side-effect'), { timeout: 1000 }).toBe(true)
    expect(events().filter(event => event.event === 'call')).toHaveLength(1)
  } finally {
    await source.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})


it('reports unknown when SDK output validation throws after the server commits a side effect', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-mcp-output-'))
  const log = path.join(home, 'protocol.jsonl')
  const source = new McpToolSource([{ name: 'fixture', command: process.execPath, args: [fixture, log], env: {}, timeoutMs: 1000 }], {
    log: () => {}, metrics: { increment() {} }, redact: text => text, spill: { put: () => 'spill' }, workspaceDir: home,
  })
  try {
    await source.specs()
    const error = await source.invoke('mcp__fixture__effect', {}).catch(error => error)
    const events = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(events.filter(event => event.event === 'side-effect')).toHaveLength(1)
    expect(events.filter(event => event.event === 'call')).toHaveLength(1)
    expect(error).toMatchObject({ code: 'OUTCOME_UNKNOWN', status: 'unknown', retryable: false })
    const acknowledged = await source.invoke('mcp__fixture__failed_result', {}).catch(error => error)
    expect(acknowledged).toBeInstanceOf(Error)
    expect(acknowledged).not.toBeInstanceOf(McpOutcomeUnknownError)
    expect(String(acknowledged)).toContain('acknowledged failure')
  } finally {
    await source.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
