import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-worktree-audit-'))
  roots.push(root)
  const repo = path.join(root, 'repository')
  fs.mkdirSync(repo)
  const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args,
  ], { cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' } }).trim()
  git(repo, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n')
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.scratch\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'initial')
  return { root, repo, git }
}

function command(repo: string, base: string, overrides: NodeJS.ProcessEnv = {}, preload?: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', ...(preload ? ['--import', preload] : []), 'src/cli/main.ts',
    'workflow', 'worktree-audit', repo, '--base', base], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...overrides },
  })
}

function digest(file: string) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

describe('read-only worktree audit', () => {
  it('pins the base and distinguishes primary, linked, dirty, detached, locked and missing registrations', () => {
    const { root, repo, git } = fixture()
    const linked = path.join(root, 'work tree')
    const detached = path.join(root, 'detached')
    const missing = path.join(root, 'missing')
    const marker = path.join(root, 'fsmonitor-ran')
    git(repo, 'worktree', 'add', '-qb', 'topic', linked)
    git(repo, 'worktree', 'add', '-q', '--detach', detached)
    git(repo, 'worktree', 'add', '-qb', 'deleted', missing)
    fs.renameSync(missing, path.join(root, 'moved'))
    fs.writeFileSync(path.join(detached, 'ignored.scratch'), 'ignore me')
    fs.writeFileSync(path.join(linked, 'tracked.txt'), 'candidate revision\n')
    git(linked, 'commit', '-qam', 'topic')
    fs.writeFileSync(path.join(linked, 'tracked.txt'), 'local edit\n')
    fs.writeFileSync(path.join(linked, 'extra.txt'), 'untracked\n')
    git(repo, 'worktree', 'lock', '--reason', 'Owner still working', linked)
    fs.writeFileSync(path.join(repo, 'new.txt'), 'second base commit\n')
    git(repo, 'add', 'new.txt')
    git(repo, 'commit', '-qm', 'advance main')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const hook = path.join(root, 'fsmonitor-hook')
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 })
    git(repo, 'config', 'core.fsmonitor', hook)
    const filter = path.join(root, 'clean-filter')
    fs.writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 })
    git(repo, 'config', 'filter.audit.clean', filter)
    fs.writeFileSync(path.join(linked, '.gitattributes'), 'tracked.txt filter=audit\n')
    const index = git(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    const before = digest(index)
    const base = git(repo, 'rev-parse', 'HEAD')

    const result = command(linked, 'refs/remotes/origin/main', {
      GIT_DIR: '/wrong-repo', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: hook,
    })
    expect(result.status, result.stderr).toBe(0)
    const audit = JSON.parse(result.stdout)
    expect(audit).toMatchObject({ base: { input: 'refs/remotes/origin/main', commit: base } })
    expect(audit.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: fs.realpathSync(repo), primary: true, branch: 'refs/heads/main', ancestry: 'merged', status: { tracked: false, untracked: false, ignored: false } }),
      expect.objectContaining({ path: fs.realpathSync(linked), primary: false, branch: 'refs/heads/topic', locked: true, ancestry: 'unmerged', status: { tracked: true, untracked: true, ignored: false } }),
      expect.objectContaining({ path: fs.realpathSync(detached), head: expect.not.stringMatching(base), detached: true, ancestry: 'merged', status: { tracked: false, untracked: false, ignored: true } }),
      expect.objectContaining({ path: path.join(fs.realpathSync(root), 'missing'), prunable: true, status: null }),
    ]))
    expect(audit.worktrees.every((item: { eligibility: string }) => item.eligibility === 'unknown')).toBe(true)
    expect(digest(index)).toBe(before)
    expect(fs.readFileSync(path.join(linked, 'tracked.txt'), 'utf8')).toBe('local edit\n')
    expect(fs.existsSync(marker)).toBe(false)
  }, 30_000)

  it('reports unknown status when the registered index changes during inspection', () => {
    const { root, repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const index = git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    const before = digest(index)
    const replacement = path.join(root, 'staged-index')
    fs.copyFileSync(index, replacement)
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'edit enters the live index during status\n')
    execFileSync('/usr/bin/git', ['add', '--', 'tracked.txt'], {
      cwd: repo, env: { PATH: '/usr/bin:/bin', HOME: root, GIT_INDEX_FILE: replacement },
    })
    const shim = path.join(root, 'mutate-index.mjs')
    fs.writeFileSync(shim, `
      import childProcess from 'node:child_process'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = childProcess.spawn
      childProcess.spawn = (command, args, ...options) => {
        if (args.includes('status') && args.includes('--porcelain=v1')) {
          fs.copyFileSync(process.env.AUDIT_REPLACEMENT_INDEX, process.env.AUDIT_LIVE_INDEX)
        }
        return spawn(command, args, ...options)
      }
      syncBuiltinESMExports()
    `)
    const result = command(repo, head, { AUDIT_LIVE_INDEX: index, AUDIT_REPLACEMENT_INDEX: replacement }, shim)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).worktrees).toMatchObject([
      { head, ancestry: 'merged', status: null, eligibility: 'unknown' },
    ])
    expect(digest(index)).not.toBe(before)
    expect(digest(index)).toBe(digest(replacement))
  }, 30_000)

  it('rejects abbreviated, missing and unrelated Git objects', () => {
    const { repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const blob = git(repo, 'rev-parse', 'HEAD:tracked.txt')
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}')
    const unrelated = git(repo, 'commit-tree', tree, '-m', 'unrelated root')
    for (const base of ['HEAD', 'main', head.slice(0, 12), blob, unrelated, 'refs/remotes/origin/main', 'f'.repeat(head.length)]) {
      expect(command(repo, base).status, base).toBe(1)
    }
  }, 30_000)
})
