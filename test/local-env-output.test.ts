import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalEnv } from '../src/env/local-env.ts'

const roots: string[] = []
function environment(maxOutputBytes: number, extra: { redactValues?: string[]; timeoutMs?: number } = {}): LocalEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-output-'))
  roots.push(root)
  return new LocalEnv(root, { maxOutputBytes, timeoutMs: 3000, ...extra, sandbox: { enabled: false } })
}
function nodeCommand(source: string): string {
  return `'${process.execPath.replaceAll("'", "'\\''")}' -e '${source.replaceAll("'", "'\\''")}'`
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

describe('LocalEnv bounded UTF-8 output', () => {
  it('decodes UTF-8 spanning subprocess chunks independently on both streams', async () => {
    const result = await environment(100).bash('split', nodeCommand(`
      process.stdout.write(Buffer.from([0xe4]));
      process.stderr.write(Buffer.from([0xf0, 0x9f]));
      setTimeout(() => {
        process.stdout.write(Buffer.from([0xbd, 0xa0]));
        process.stderr.write(Buffer.from([0x98, 0x80]));
      }, 100);
    `))
    expect(result).toEqual({ code: 0, stdout: '你', stderr: '😀' })
  })

  it.each([0, 1, 10, 13, 14, 16, 20])('limits multibyte output and truncation markers to %i bytes', async limit => {
    const result = await environment(limit).bash('cap', nodeCommand('process.stdout.write("你".repeat(40)); process.stderr.write("😀".repeat(40))'))
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(limit)
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(limit)
    expect(result.stdout).not.toContain('\uFFFD')
    expect(result.stderr).not.toContain('\uFFFD')
    if (limit >= 12) {
      expect(result.stdout).toContain('[truncated]')
      expect(result.stderr).toContain('[truncated]')
    }
  })

  it('preserves exact-cap output and independent stream budgets', async () => {
    const result = await environment(6).bash('exact', nodeCommand('process.stdout.write("你好"); process.stderr.write("abcdef")'))
    expect(result).toEqual({ code: 0, stdout: '你好', stderr: 'abcdef' })
    const empty = await environment(0).bash('empty', nodeCommand(''))
    expect(empty).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('keeps the returned budget after a short secret expands during redaction', async () => {
    const result = await environment(12, { redactValues: ['x'] }).bash('secret', nodeCommand('process.stdout.write("x|x|x"); process.stderr.write("x")'))
    expect(result.stdout).not.toContain('x')
    expect(result.stderr).toBe('[redacted]')
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(12)
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(12)
  })

  it('retains timeout termination and budgets the timeout diagnostic', async () => {
    const result = await environment(64, { timeoutMs: 150 }).bash('timeout', nodeCommand('process.stderr.write("你".repeat(100)); setTimeout(() => {}, 3000)'))
    expect(result.code).toBe(124)
    expect(result.stderr).toContain('[timeout]')
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64)
    expect(result.stderr).not.toContain('\uFFFD')
  })

  it('applies the configured redactor to generated truncation diagnostics', async () => {
    const result = await environment(30, { redactValues: ['[truncated]'] }).bash('marker', nodeCommand('process.stdout.write("a".repeat(100))'))
    expect(result.stdout).not.toContain('[truncated]')
    expect(result.stdout).toContain('[redacted]')
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(30)
  })
})
