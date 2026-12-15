import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dirs: string[] = []

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-agents-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function runCli(home: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('lofibot agents', () => {
  it('lists the configured local agents', () => {
    const home = tempHome()
    fs.writeFileSync(path.join(home, 'local-agents.json'), JSON.stringify({
      agents: [{
        id: 'claude',
        command: 'claude',
        args: ['-p', '{task}'],
        description: 'Claude Code',
      }],
    }))
    const result = runCli(home, ['agents'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('claude')
    expect(result.stdout).toContain('Claude Code')
  })

  it('emits the configuration as JSON', () => {
    const home = tempHome()
    fs.writeFileSync(path.join(home, 'local-agents.json'), JSON.stringify({
      agents: [{ id: 'codex', command: 'codex', args: ['exec', '{task}'] }],
    }))
    const result = runCli(home, ['agents', '--json'])
    expect(result.status, result.stderr).toBe(0)
    const agents = JSON.parse(result.stdout) as { id: string }[]
    expect(agents.map(agent => agent.id)).toEqual(['codex'])
  })

  it('says so when no Harness is present on PATH', () => {
    const result = runCli(tempHome(), ['agents'], { PATH: '/definitely-empty' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('no local agents configured')
  })

  it('lists detected Harnesses when no local-agent config exists', () => {
    const home = tempHome()
    const bin = tempHome()
    for (const command of ['claude', 'codex', 'opencode', 'hermes', 'dsh', 'pi']) {
      const executable = path.join(bin, command)
      fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n')
      fs.chmodSync(executable, 0o755)
    }
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'agents', '--json'], {
      cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, LOFIBOT_HOME: home, PATH: bin, NODE_NO_WARNINGS: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect((JSON.parse(result.stdout) as Array<{ id: string }>).map(agent => agent.id)).toEqual(['claude', 'codex', 'opencode', 'hermes', 'deepseek', 'pi'])
  })
})
