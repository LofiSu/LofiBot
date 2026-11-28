import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dirs: string[] = []

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-skills-'))
  dirs.push(dir)
  return dir
}

function writeSkill(home: string, id: string, description: string): void {
  const dir = path.join(home, 'skills', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${description}\n---\nbody\n`)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function runCli(home: string, args: string[], env?: NodeJS.ProcessEnv, preload?: string) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...(preload ? ['--import', preload] : []), 'src/cli/main.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...env, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('lofibot skills', () => {
  it('lists the configured playbooks', () => {
    const home = tempHome()
    writeSkill(home, 'deploy', 'Check the deploy health.')
    const result = runCli(home, ['skills'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('deploy')
    expect(result.stdout).toContain('Check the deploy health.')
  })

  it('emits the index as JSON', () => {
    const home = tempHome()
    writeSkill(home, 'release', 'Cut a release.')
    const result = runCli(home, ['skills', '--json'])
    expect(result.status, result.stderr).toBe(0)
    const skills = JSON.parse(result.stdout) as { id: string; description: string }[]
    expect(skills).toEqual([{ id: 'release', description: 'Cut a release.' }])
  })

  it('says so when nothing is configured', () => {
    const result = runCli(tempHome(), ['skills'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('no skills configured')
  })

  it('validates a named skill and reports broken or escaping references without reading their contents', () => {
    const home = tempHome()
    const other = path.join(home, 'skills', 'related')
    const current = path.join(home, 'skills', 'release')
    fs.mkdirSync(other, { recursive: true })
    fs.mkdirSync(current, { recursive: true })
    fs.writeFileSync(path.join(other, 'SKILL.md'), '---\nname: related\ndescription: Related playbook\n---\nFollow procedure.\n')
    fs.writeFileSync(path.join(current, 'local guide.md'), 'fixture private reference')
    fs.writeFileSync(path.join(current, 'setup(v2).md'), 'fixture private reference')
    const file = path.join(current, 'SKILL.md')
    const valid = '---\nname: release\ndescription: Cut a release.\n---\n'
      + '[Guide](<local guide.md>) and [related](../related/SKILL.md).\n'
      + '[Setup](setup(v2).md) and `[literal](missing-inline.md)`.\n'
      + '```md\n[example](missing-fenced.md)\n```\n'
      + '> ```md\n> [example](missing-quoted.md)\n> ```\n'
    fs.writeFileSync(file, valid)
    const pass = runCli(home, ['skills', 'validate', 'release'])
    expect(pass.status, pass.stderr).toBe(0)
    expect(JSON.parse(pass.stdout)).toMatchObject({ id: 'release', ok: true, issues: [], digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const privateFile = path.join(home, 'external-secret')
    fs.writeFileSync(privateFile, 'private sentinel')
    fs.symlinkSync(privateFile, path.join(current, 'unsafe.md'))
    fs.writeFileSync(file, valid.replace('name: release', 'name: mismatch')
      + '[missing](missing.md) [escape](../../external-secret) [link](unsafe.md)\n'
      + '[Open [guide]](missing-nested.md)\n')
    const fail = runCli(home, ['skills', 'validate', 'release'])
    expect(fail.status, fail.stderr).toBe(1)
    expect(JSON.parse(fail.stdout)).toMatchObject({ ok: false, issues: [
      { code: 'name-does-not-match-directory' },
      { code: 'missing-reference', link: 'missing.md' },
      { code: 'outside-skill-directory', link: '../../external-secret' },
      { code: 'symlink-reference', link: 'unsafe.md' },
      { code: 'missing-reference', link: 'missing-nested.md' },
    ] })
    expect(fail.stdout + fail.stderr).not.toContain('private sentinel')
    expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)
  }, 35_000)

  it('tries the validated skill with a fresh authorized text-only model request', () => {
    const home = tempHome()
    const dir = path.join(home, 'skills', 'status')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      '---\nname: status\ndescription: Return an application status.\n---\nGive the status in uppercase.\n')
    const shim = path.join(home, 'fixture.mjs')
    const capture = path.join(home, 'request.json')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      globalThis.fetch = async (url, options) => {
        fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ url, redirect: options.redirect, body: JSON.parse(options.body) }))
        const content = process.env.SKILL_TRIAL_OVERSIZE === '1' ? 'x'.repeat(70 * 1024) : 'READY'
        return Response.json({ choices: [{ message: { content } }] })
      }
    `)
    const base = 'https://skill-model.invalid/v1'
    const run = (expected: string, authorized: string, oversize = false) => runCli(home, [
      'skills', 'try', 'status', '--expect', expected, 'What is the status?',
    ], {
      LOFIBOT_API_BASE: base, LOFIBOT_API_KEY: 'fixture', LOFIBOT_API_MODEL: 'model',
      LOFIBOT_SKILL_MODEL_BASE: authorized, SKILL_TRIAL_OVERSIZE: oversize ? '1' : '0',
      LOFIBOT_TOOL_PERMISSIONS: undefined,
    }, shim)
    expect(run('READY', 'https://unrelated.invalid').status).toBe(1)
    expect(fs.existsSync(capture)).toBe(false)
    const passed = run('READY', base)
    expect(passed.status, passed.stderr).toBe(0)
    const result = JSON.parse(passed.stdout)
    expect(result).toMatchObject({ id: 'status', ok: true, actual: 'READY', digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const request = JSON.parse(fs.readFileSync(capture, 'utf8'))
    expect(request).toMatchObject({ redirect: 'error', url: base + '/chat/completions', body: {
      messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'system', content: 'Give the status in uppercase.' },
        { role: 'user', content: 'What is the status?' },
      ],
    } })
    expect(request.body.tools).toEqual([])
    const failed = run('EXPECTED_OUTPUT_SENTINEL', base)
    expect(failed.status, failed.stderr).toBe(1)
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, actual: 'READY', digest: result.digest })
    expect(fs.readFileSync(capture, 'utf8')).not.toContain('EXPECTED_OUTPUT_SENTINEL')
    const oversized = run('READY', base, true)
    expect(oversized.status).toBe(1)
    expect(oversized.stderr).toContain('skill trial model request failed')
    expect(oversized.stdout).toBe('')
    expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)
  }, 40_000)

  it('includes the skills index in the rendered prompt', () => {
    const home = tempHome()
    writeSkill(home, 'deploy', 'Check the deploy health.')
    const result = runCli(home, ['prompt', '--layers'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/skills\s+\d+ chars\s+.*skills/)
  })
})
