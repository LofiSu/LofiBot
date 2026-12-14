import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runDemo } from '../src/cli/demo.ts'
import { Runtime } from '../src/runtime.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it('runs an omitted-home demo in a temporary profile without deleting the configured profile', async () => {
  const configured = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-profile-test-'))
  let demoHome: string | undefined
  try {
    fs.writeFileSync(path.join(configured, 'history-marker'), 'keep')
    vi.stubEnv('LOFIBOT_HOME', configured)
    vi.stubEnv('LOFIBOT_API_BASE', 'http://127.0.0.1:1/v1')
    vi.stubEnv('LOFIBOT_API_KEY', 'fixture-key')
    vi.stubEnv('LOFIBOT_API_MODEL', 'fixture-model')
    // Stop before model/network work, after the destructive setup boundary.
    vi.spyOn(Runtime, 'create').mockImplementation(options => {
      demoHome = options.home
      throw new Error('fixture stop')
    })
    await expect(runDemo()).rejects.toThrow('fixture stop')
    expect(fs.readFileSync(path.join(configured, 'history-marker'), 'utf8')).toBe('keep')
    expect(demoHome).not.toBe(configured)
    expect(path.basename(demoHome!)).toMatch(/^lofibot-demo-/)
  } finally {
    fs.rmSync(configured, { recursive: true, force: true })
    if (demoHome && demoHome !== configured) fs.rmSync(demoHome, { recursive: true, force: true })
  }
})
