import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { McpToolSource } from '../src/harness/mcp.ts'

it.skipIf(process.platform !== 'darwin')('binds and consumes desktop control references through MCP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lofibot-desktop-test-'))
  const helper = join(dir, 'helper')
  const script = fileURLToPath(new URL('../src/env/macos-desktop-mcp.ts', import.meta.url))
  const target = { path: [0], role: 'AXTextField', label: 'Message', identifier: 'message' }
  await writeFile(helper, [
    `#!${process.execPath}`,
    "const fs = require('node:fs')",
    "const request = JSON.parse(fs.readFileSync(0, 'utf8'))",
    "if (process.argv[2] !== 'com.example.test' || process.argv[3] !== '/Applications/Test.app') process.exit(1)",
    `const target = ${JSON.stringify(target)}`,
    "const windowTitle = 'Test window'",
    "if (request.action === 'inspect') console.log(JSON.stringify({ pid: 42, windowTitle, windowNumber: 123, controls: [target] }))",
    "else if (request.action === 'capture') console.log(JSON.stringify({ image: Buffer.from('test image').toString('base64') }))",
    "else if (request.action === 'set_text' && request.pid === 42 && request.windowNumber === 123 && request.windowTitle === windowTitle && JSON.stringify(request.target) === JSON.stringify(target)) console.log(JSON.stringify({ applied: request.text }))",
    "else process.exit(1)",
  ].join('\n'), { mode: 0o700 })

  const mcp = new McpToolSource([{
    name: 'desktop', command: process.execPath,
    args: ['--import', 'tsx', script, helper, 'com.example.test', '/Applications/Test.app'], timeoutMs: 5000,
    env: { LOFIBOT_DESKTOP_TEXT_LABELS: JSON.stringify([target.label]) },
  }], {
    log: () => {}, metrics: { increment: () => {} }, redact: text => text,
    spill: { put: () => 'spill' }, workspaceDir: dir,
  })

  try {
    const capture = await mcp.invoke('mcp__desktop__capture_window', {}) as { mimeTypes: string[] }
    expect(capture.mimeTypes).toEqual(['image/jpeg'])
    const inspection = JSON.parse(await mcp.invoke('mcp__desktop__inspect_window', {}) as string)
    const { controlId } = inspection.controls[0]
    const args = { controlId, action: 'set_text', text: 'Hello from LofiBot' }
    await expect(mcp.invoke('mcp__desktop__act_on_control', args)).resolves.toContain('Hello from LofiBot')
    await expect(mcp.invoke('mcp__desktop__act_on_control', args)).rejects.toThrow(/Inspect the window again/)
    const next = JSON.parse(await mcp.invoke('mcp__desktop__inspect_window', {}) as string)
    await expect(mcp.invoke('mcp__desktop__act_on_control', {
      controlId: next.controls[0].controlId, action: 'press',
    })).rejects.toThrow(/owner has not enabled/)
    await expect(mcp.invoke('mcp__desktop__open_app', { bundleId: 'com.other.app' })).rejects.toThrow(/invalid arguments/)
  } finally {
    await mcp.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)
