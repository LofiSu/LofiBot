import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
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
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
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

  it('creates a canonical package before validating and trying it offline', () => {
    const home = tempHome()
    const body = 'Give the status in uppercase.\n'
    const result = runCli(home, ['skills', 'create', 'status', '--description', 'Status: "ready".', body])
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout)
    const file = path.join(home, 'skills', 'status', 'SKILL.md')
    expect(fs.lstatSync(file).isFile()).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('---\nname: status\ndescription: "Status: \\"ready\\"."\n---\n\n' + body)
    expect(JSON.parse(runCli(home, ['skills', 'validate', 'status']).stdout)).toEqual(report)
    const shim = path.join(home, 'fixture.mjs')
    fs.writeFileSync(shim, `
      globalThis.fetch = async (_url, options) => {
        const request = JSON.parse(options.body)
        if (!request.messages.some(message => message.content === 'Give the status in uppercase.')) throw new Error('missing skill')
        return Response.json({ choices: [{ message: { content: 'READY' } }] })
      }
    `)
    const trial = runCli(home, ['skills', 'try', 'status', '--expect', 'READY', 'What is the status?'], {
      LOFIBOT_API_BASE: 'https://skill-model.invalid/v1', LOFIBOT_API_KEY: 'fixture', LOFIBOT_API_MODEL: 'model',
      LOFIBOT_SKILL_MODEL_BASE: 'https://skill-model.invalid/v1',
      LOFIBOT_TOOL_PERMISSIONS: undefined,
    }, shim)
    expect(trial.status, trial.stderr).toBe(0)
    expect(JSON.parse(trial.stdout)).toMatchObject({ id: 'status', ok: true, actual: 'READY', digest: report.digest })
  }, 40_000)

  it('rejects invalid input, existing packages and symlink roots', () => {
    const home = tempHome()
    const create = (id: string, description: string, body: string) =>
      runCli(home, ['skills', 'create', id, '--description', description, body])
    expect(create('../escaped', 'escape', 'Body').status).toBe(1)
    expect(create('broken', 'Known rules', '[Escape](../../outside.md)').status).toBe(1)
    expect(create('empty', 'Known rules', '   ').status).toBe(1)
    expect(create('large', 'Known rules', 'x'.repeat(16_001)).status).toBe(1)
    expect(create('multiline', 'Inject\nname: different', 'Body').status).toBe(1)
    const root = path.join(home, 'skills')
    fs.mkdirSync(root, { recursive: true })
    expect(fs.readdirSync(root)).toEqual([])
    writeSkill(home, 'existing', 'Keep this')
    const existing = path.join(root, 'existing')
    fs.writeFileSync(path.join(existing, 'notes.md'), 'Keep this too')
    expect(create('existing', 'Replace it', 'New body').status).toBe(1)
    expect(fs.readFileSync(path.join(existing, 'SKILL.md'), 'utf8')).toContain('Keep this')
    expect(fs.readFileSync(path.join(existing, 'notes.md'), 'utf8')).toBe('Keep this too')
    const outside = tempHome()
    const linkedHome = tempHome()
    fs.symlinkSync(outside, path.join(linkedHome, 'skills'))
    expect(runCli(linkedHome, ['skills', 'create', 'escaped', '--description', 'No escapes', 'Body']).status).toBe(1)
    fs.symlinkSync(outside, path.join(root, 'linked'))
    expect(create('linked', 'No escapes', 'Body').status).toBe(1)
    expect(fs.lstatSync(path.join(root, 'linked')).isSymbolicLink()).toBe(true)
    expect(fs.readdirSync(outside)).toEqual([])
  }, 40_000)

  it('validates invalid input before creating the owner home or skills root', () => {
    const parent = tempHome()
    const home = path.join(parent, 'new-home')
    const create = (at: string) => runCli(at, [
      'skills', 'create', 'broken', '--description', 'A local guide', '[Missing](guide.md)',
    ])
    expect(create(home).status).toBe(1)
    expect(fs.readdirSync(parent)).toEqual([])
    expect(create(parent).status).toBe(1)
    expect(fs.readdirSync(parent)).toEqual([])
  }, 40_000)

  it('retries after a process stops immediately before publication and leaves empty conflicts intact', () => {
    const home = tempHome()
    const shim = path.join(home, 'interrupt.mjs')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      import path from 'node:path'
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (path.basename(to) === 'recoverable' && path.basename(path.dirname(to)) === 'skills') process.kill(process.pid, 'SIGKILL')
        else return rename(from, to)
        throw new Error('expected process interruption')
      }
    `)
    const args = ['skills', 'create', 'recoverable', '--description', 'Recover a skill', 'Body']
    const root = path.join(home, 'skills')
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true })
    const interrupted = runCli(home, args, undefined, shim)
    expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL')
    expect(fs.existsSync(path.join(root, 'recoverable'))).toBe(false)
    expect(runCli(home, args).status).toBe(0)
    expect(fs.readFileSync(path.join(root, 'recoverable', 'SKILL.md'), 'utf8')).toContain('Body')
    expect(runCli(home, ['skills', 'create', 'empty', '--description', 'Preserve empty', 'Body']).status).toBe(1)
    expect(fs.readdirSync(path.join(root, 'empty'))).toEqual([])
  }, 40_000)

  it('preserves a late unmanaged file and rejects an aliased publication lock', () => {
    const home = tempHome()
    const shim = path.join(home, 'unmanaged.mjs')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      import path from 'node:path'
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (path.basename(to) === 'unmanaged') fs.writeFileSync(to, 'Owner file', { flag: 'wx' })
        return rename(from, to)
      }
    `)
    expect(runCli(home, ['skills', 'create', 'unmanaged', '--description', 'Skill', 'Body'], undefined, shim).status).toBe(1)
    expect(fs.readFileSync(path.join(home, 'skills', 'unmanaged'), 'utf8')).toBe('Owner file')
    const lock = path.join(home, '.skill-authoring.sqlite')
    const outside = path.join(home, 'keep.txt')
    fs.writeFileSync(outside, 'Keep')
    fs.unlinkSync(lock)
    fs.symlinkSync(outside, lock)
    expect(runCli(home, ['skills', 'create', 'another', '--description', 'Skill', 'Body']).status).toBe(1)
    expect(fs.lstatSync(lock).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(outside, 'utf8')).toBe('Keep')
  }, 40_000)

  it('allows only one concurrent creator and retains the winning complete package', async () => {
    const home = tempHome()
    const create = (body: string) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts',
        'skills', 'create', 'same', '--description', 'One writer', body], {
        env: { ...process.env, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' }, stdio: 'ignore',
      })
      child.once('error', reject)
      child.once('close', resolve)
    })
    const statuses = await Promise.all([create('First body'), create('Second body')])
    expect(statuses).toEqual(expect.arrayContaining([0, 1]))
    const root = path.join(home, 'skills')
    expect(fs.readdirSync(root)).toEqual(['same'])
    expect(fs.readFileSync(path.join(root, 'same', 'SKILL.md'), 'utf8')).toContain(statuses[0] === 0 ? 'First body' : 'Second body')
  }, 40_000)

  it('updates only SKILL.md with exact authored bytes and resolves references in the published package', () => {
    const home = tempHome()
    const dir = path.join(home, 'skills', 'guide')
    fs.mkdirSync(dir, { recursive: true })
    const canonical = path.join(dir, 'SKILL.md')
    const original = '---\nname: guide\ndescription: Original\n---\nOriginal body\n'
    fs.writeFileSync(canonical, original)
    fs.writeFileSync(path.join(dir, 'reference.md'), 'Keep this')
    const draft = path.join(home, 'draft.md')
    const authored = '---\r\nname: guide\r\ndescription: New\r\nversion: 2\r\n---\r\n\r\n[Guide](reference.md)  \r\n'
    fs.writeFileSync(draft, authored)
    const expected = createHash('sha256').update(original).digest('hex')
    const update = () => runCli(home, ['skills', 'update', 'guide', '--expect-digest', expected, '--file', draft])
    const result = update()
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, digest: createHash('sha256').update(authored).digest('hex') })
    expect(fs.readFileSync(canonical, 'utf8')).toBe(authored)
    expect(fs.readFileSync(path.join(dir, 'reference.md'), 'utf8')).toBe('Keep this')
    expect(fs.readdirSync(dir).sort()).toEqual(['SKILL.md', 'reference.md'])
    const stale = update()
    expect(stale.status).toBe(1)
    expect(stale.stderr).toContain('digest')
    expect(fs.readFileSync(canonical, 'utf8')).toBe(authored)
  }, 40_000)

  it('rejects invalid replacements and linked inputs or targets without creating a lock', () => {
    const home = tempHome()
    const dir = path.join(home, 'skills', 'guide')
    fs.mkdirSync(dir, { recursive: true })
    const canonical = path.join(dir, 'SKILL.md')
    const original = '---\nname: guide\ndescription: Original\n---\nOriginal body\n'
    fs.writeFileSync(canonical, original)
    const draft = path.join(home, 'draft.md')
    const alias = path.join(home, 'alias.md')
    fs.symlinkSync(draft, alias)
    const expected = createHash('sha256').update(original).digest('hex')
    const update = (file = draft) => runCli(home, ['skills', 'update', 'guide', '--expect-digest', expected, '--file', file])
    fs.writeFileSync(draft, original + '[Missing](missing.md)')
    expect(update().status).toBe(1)
    expect(fs.readFileSync(canonical, 'utf8')).toBe(original)
    fs.writeFileSync(draft, original.replace('Original body', 'New body'))
    expect(update(alias).status).toBe(1)
    fs.unlinkSync(canonical)
    fs.symlinkSync(draft, canonical)
    expect(update().status).toBe(1)
    expect(fs.lstatSync(canonical).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(draft, 'utf8')).toContain('New body')
    expect(fs.existsSync(path.join(home, '.skill-authoring.sqlite'))).toBe(false)
  }, 40_000)

  it('serializes competing updates so one digest can authorize only one changed document', async () => {
    const home = tempHome()
    const dir = path.join(home, 'skills', 'race')
    fs.mkdirSync(dir, { recursive: true })
    const original = '---\nname: race\ndescription: Compare updates\n---\nFirst body\n'
    fs.writeFileSync(path.join(dir, 'SKILL.md'), original)
    const digest = createHash('sha256').update(original).digest('hex')
    const paths = ['draft-a.md', 'draft-b.md'].map((name, index) => {
      const file = path.join(home, name)
      fs.writeFileSync(file, original.replace('First body', `Candidate ${index}`))
      return file
    })
    const update = (file: string) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts',
        'skills', 'update', 'race', '--expect-digest', digest, '--file', file], {
        env: { ...process.env, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' }, stdio: 'ignore',
      })
      child.once('error', reject)
      child.once('close', resolve)
    })
    const outcomes = await Promise.all(paths.map(update))
    expect(outcomes).toEqual(expect.arrayContaining([0, 1]))
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(paths[outcomes.indexOf(0)]!, 'utf8'))
    expect(fs.readdirSync(dir)).toEqual(['SKILL.md'])
  }, 40_000)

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
