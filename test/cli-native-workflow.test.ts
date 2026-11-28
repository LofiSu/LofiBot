import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

it('runs a native repair through the CLI and leaves the source unchanged', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-cli-workflow-'))
  try {
    const source = path.join(home, 'source')
    fs.mkdirSync(source)
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: source, encoding: 'utf8' }).trim()
    git('init', '-q', '--template=')
    const answer = path.join(source, 'answer.txt')
    fs.writeFileSync(answer, 'old')
    git('add', 'answer.txt')
    git('-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '-qm', 'baseline')
    const baseline = git('rev-parse', 'HEAD')
    const gitTool = process.platform === 'darwin' ? '/Library/Developer/CommandLineTools/usr/bin/git' : '/usr/bin/git'
    fs.writeFileSync(path.join(home, 'native-bug-fix.json'), JSON.stringify({
      id: 'fixture', source, baseline,
      verification: {
        argv: [process.execPath, '-e', "process.exit(require('node:fs').readFileSync('answer.txt', 'utf8') === 'fixed' ? 0 : 1)"],
        environmentRevision: 'fixture-v1', expectedFailure: 1,
      },
      implementation: { argv: [process.execPath, '-e', `
        if (process.argv[1] !== 'fix the fixture') process.exit(4)
        require('node:fs').writeFileSync('answer.txt', 'fixed')
        require('node:child_process').execFileSync(${JSON.stringify(gitTool)}, [
          '-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '-qam', 'repair fixture',
        ])
      `, '--'] },
    }), { mode: 0o600 })
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', 'src/cli/main.ts', 'workflow', 'bug-fix', 'fixture', 'fix the fixture',
    ], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
      env: {
        PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home,
        TSX_DISABLE_CACHE: '1', LOFIBOT_ALLOW_MOCK_FIXTURE: '1', NODE_NO_WARNINGS: '1', CI: 'true',
      },
    })
    expect(result.status, result.stderr || result.error?.message).toBe(0)
    expect(result.stdout).toContain('workflow: bug-fix v1 succeeded')
    expect(result.stdout).toContain('candidate status=succeeded')
    expect(git('rev-parse', 'HEAD')).toBe(baseline)
    expect(fs.readFileSync(answer, 'utf8')).toBe('old')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 35_000)

it('resumes and retries a native Ticket from the standalone owner CLI', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-native-controls-'))
  try {
    const source = path.join(home, 'source')
    fs.mkdirSync(source)
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: source, encoding: 'utf8' }).trim()
    git('init', '-q', '--template=')
    git('-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-qm', 'baseline')
    fs.writeFileSync(path.join(home, 'native-bug-fix.json'), JSON.stringify({
      id: 'fixture', source, baseline: git('rev-parse', 'HEAD'),
      verification: { argv: [process.execPath, '-e', 'process.exit(1)'], environmentRevision: 'fixture', expectedFailure: 1 },
    }), { mode: 0o600 })
    function run(...args: string[]) {
      return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
        env: {
          PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home,
          TSX_DISABLE_CACHE: '1', LOFIBOT_ALLOW_MOCK_FIXTURE: '1', NODE_NO_WARNINGS: '1', CI: 'true',
        },
      })
    }
    const opened = run('workflow', 'bug-fix', 'fixture', 'wait for implementation')
    expect(opened.status, opened.stderr).toBe(0)
    expect(opened.stdout).toContain('workflow: bug-fix v1 waiting')
    const ticket = /^ticket: (\S+)$/m.exec(opened.stdout)?.[1]
    expect(ticket).toBeTruthy()
    const paused = run('pause', ticket!)
    expect(paused.status, paused.stderr).toBe(0)
    const pausedReceipt = run('receipt', ticket!)
    expect(pausedReceipt.status, pausedReceipt.stderr).toBe(0)
    expect(pausedReceipt.stdout).toContain('workflow: bug-fix v1 paused')
    const resumed = run('resume', ticket!)
    expect(resumed.status, resumed.stderr).toBe(0)
    expect(resumed.stdout).toContain('resumed ' + ticket)
    const retried = run('retry', ticket!)
    expect(retried.status, retried.stderr).toBe(0)
    expect(retried.stdout).toContain('native workflow retry requested')
    const receipt = run('receipt', ticket!)
    expect(receipt.status, receipt.stderr).toBe(0)
    expect(receipt.stdout).toContain('implement status=waiting attempts=3')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 45_000)
