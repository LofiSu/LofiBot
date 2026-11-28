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

function command(repo: string, base: string, overrides: NodeJS.ProcessEnv = {}, preload?: string, extra: string[] = []) {
  return spawnSync(process.execPath, ['--import', 'tsx', ...(preload ? ['--import', preload] : []), 'src/cli/main.ts',
    'workflow', 'worktree-audit', repo, '--base', base, ...extra], {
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

  it('correlates only opt-in same-repository pull requests and fails closed on incomplete reads', () => {
    const { root, repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const branches = ['feature/login', 'forked', 'wrong-base', 'redirected', 'unauthorized', 'rate-limited', 'paginated', 'oversized']
    for (const [index, branch] of branches.entries()) git(repo, 'worktree', 'add', '-qb', branch, path.join(root, 'tree-' + index))
    git(repo, 'worktree', 'add', '-q', '--detach', path.join(root, 'detached'))
    const missing = path.join(root, 'missing')
    git(repo, 'worktree', 'add', '-qb', 'missing', missing)
    fs.renameSync(missing, path.join(root, 'moved'))
    const requests = path.join(root, 'requests.ndjson')
    const shim = path.join(root, 'mock-fetch.mjs')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      globalThis.fetch = async (url, options) => {
        const request = new URL(url)
        const head = request.searchParams.get('head')
        const branch = head?.slice('Owner:'.length)
        fs.appendFileSync(process.env.AUDIT_REQUESTS, JSON.stringify({
          host: request.host, path: request.pathname, head, state: request.searchParams.get('state'),
          method: options.method, redirect: options.redirect,
          authenticated: options.headers.Authorization === 'Bearer unit-fixture',
        }) + '\\n')
        if (branch === 'main') return Response.json([])
        if (branch === 'redirected') return new Response('', { status: 301 })
        if (branch === 'unauthorized') return Response.json({ message: 'unauthorized' }, { status: 401 })
        if (branch === 'rate-limited') return Response.json({ message: 'limit' }, { status: 403 })
        if (branch === 'paginated') return Response.json([], { headers: { link: '<next>; rel="next"' } })
        if (branch === 'oversized') return Response.json(['x'.repeat(600 * 1024)])
        return Response.json([{
          number: 17, state: 'open',
          head: { ref: branch, sha: 'f'.repeat(40), repo: { full_name: branch === 'forked' ? 'Owner/Fork' : 'OWNER/PROJECT' } },
          base: { repo: { full_name: branch === 'wrong-base' ? 'Other/Project' : 'Owner/Project' } },
        }])
      }
    `)
    const env = { LOFIBOT_HOME: path.join(root, 'missing-profile'), AUDIT_REQUESTS: requests, GH_TOKEN: 'unit-fixture', GH_HOST: 'unrelated.invalid' }
    const local = command(repo, head, env, shim)
    expect(local.status, local.stderr).toBe(0)
    expect(fs.existsSync(requests)).toBe(false)

    const result = command(repo, head, env, shim, ['--rune-usage', '--github-repo', 'Owner/Project'])
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout)
    expect(report.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ branch: 'refs/heads/main', pullRequest: { state: 'no-open-in-scope', repository: 'Owner/Project', head: 'Owner:main' } }),
      expect.objectContaining({ branch: 'refs/heads/feature/login', pullRequest: {
        state: 'open', repository: 'Owner/Project', head: 'Owner:feature/login', protected: true, numbers: [17],
      } }),
      expect.objectContaining({ branch: null, detached: true, pullRequest: 'unknown' }),
      expect.objectContaining({ branch: 'refs/heads/missing', prunable: true, pullRequest: 'unknown' }),
      ...branches.slice(1).map(branch => expect.objectContaining({ branch: 'refs/heads/' + branch, pullRequest: 'unknown' })),
    ]))
    expect(report.worktrees.every((item: { eligibility: string }) => item.eligibility === 'unknown')).toBe(true)
    const sent = fs.readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(sent).toHaveLength(branches.length + 1)
    expect(sent).toContainEqual({
      host: 'api.github.com', path: '/repos/Owner/Project/pulls', head: 'Owner:feature/login', state: 'open',
      method: 'GET', redirect: 'error', authenticated: true,
    })
    expect(result.stdout).not.toContain('unit-fixture')

    const invalid = command(repo, head, env, shim, ['--github-repo', 'Owner/../Project'])
    expect(invalid.status).toBe(1)
    expect(fs.readFileSync(requests, 'utf8').trim().split('\n')).toHaveLength(sent.length)
  }, 35_000)

  it('protects bound Rune projects in the selected profile and keeps other observations unknown', () => {
    const { root, repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const linked = path.join(root, 'linked')
    const sibling = path.join(root, 'linked-sibling')
    git(repo, 'worktree', 'add', '-qb', 'linked', linked)
    git(repo, 'worktree', 'add', '-qb', 'sibling', sibling)
    fs.mkdirSync(path.join(linked, 'nested'))
    const home = path.join(fs.realpathSync(root), 'selected')
    const otherHome = path.join(fs.realpathSync(root), 'other')
    const catalog = (profile: string, project: string, conversation: string) => {
      const desktop = path.join(profile, 'desktop')
      fs.mkdirSync(desktop, { recursive: true })
      const file = path.join(desktop, 'projects.json')
      fs.writeFileSync(file, JSON.stringify({
        version: 1,
        projects: [{ id: 1, root: fs.realpathSync(project) }],
        conversations: { [conversation]: 1 },
      }))
      return file
    }
    const selected = catalog(home, path.join(linked, 'nested'), 'private_conversation_1')
    catalog(otherHome, sibling, 'private_conversation_2')
    const before = digest(selected)
    const local = command(repo, head, { LOFIBOT_HOME: home })
    expect(local.status, local.stderr).toBe(0)
    expect(JSON.parse(local.stdout).worktrees.every((row: { usage: string }) => row.usage === 'unknown')).toBe(true)
    const result = command(repo, head, { LOFIBOT_HOME: home }, undefined, ['--rune-usage'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ branch: 'refs/heads/main', usage: 'unknown' }),
      expect.objectContaining({ branch: 'refs/heads/linked', usage: {
        state: 'bound', source: 'selected-rune-profile', protected: true,
      }, eligibility: 'unknown' }),
      expect.objectContaining({ branch: 'refs/heads/sibling', usage: 'unknown' }),
    ]))
    expect(result.stdout).not.toMatch(/private_conversation|\/selected|\/other|\/nested/u)
    expect(digest(selected)).toBe(before)
  }, 30_000)

  it('leaves Rune usage unknown for aliased, malformed or concurrently replaced catalogs', () => {
    const { root, repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const home = path.join(fs.realpathSync(root), 'selected')
    const desktop = path.join(home, 'desktop')
    const file = path.join(desktop, 'projects.json')
    fs.mkdirSync(desktop, { recursive: true })
    const valid = JSON.stringify({
      version: 1, projects: [{ id: 1, root: fs.realpathSync(repo) }], conversations: { private_bound: 1 },
    })
    const replacement = path.join(desktop, 'replacement.json')
    fs.writeFileSync(replacement, valid)
    const inspect = (preload?: string) => {
      const result = command(repo, head, { LOFIBOT_HOME: home, AUDIT_CATALOG: file, AUDIT_REPLACEMENT: replacement },
        preload, ['--rune-usage'])
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).worktrees).toMatchObject([{ usage: 'unknown', eligibility: 'unknown' }])
      expect(result.stdout + result.stderr).not.toContain('private_bound')
    }
    inspect()
    fs.symlinkSync(replacement, file)
    inspect()
    fs.unlinkSync(file)
    const alias = path.join(root, 'alias')
    fs.symlinkSync(repo, alias)
    fs.writeFileSync(file, valid.replace(fs.realpathSync(repo), path.join(fs.realpathSync(root), 'alias')))
    inspect()
    fs.writeFileSync(file, valid.replace('"private_bound":1', '"private_bound":42'))
    inspect()
    fs.writeFileSync(file, valid)
    const shim = path.join(root, 'replace-project-catalog.mjs')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      import promises from 'node:fs/promises'
      const open = promises.open
      promises.open = async (file, ...args) => {
        const handle = await open(file, ...args)
        if (file === process.env.AUDIT_CATALOG && fs.existsSync(process.env.AUDIT_REPLACEMENT)) {
          fs.renameSync(process.env.AUDIT_REPLACEMENT, file)
        }
        return handle
      }
    `)
    inspect(shim)
    expect(fs.existsSync(replacement)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(valid)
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
