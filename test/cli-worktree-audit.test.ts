import { execFile, execFileSync } from 'node:child_process'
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

function cli(args: string[], overrides: NodeJS.ProcessEnv = {}, preload?: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['--import', 'tsx', ...(preload ? ['--import', preload] : []),
      'src/cli/main.ts', 'workflow', ...args], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 25_000,
      env: { ...process.env, NODE_NO_WARNINGS: '1', ...overrides },
    }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr })
    })
  })
}

function command(repo: string, base: string, overrides: NodeJS.ProcessEnv = {}, preload?: string, extra: string[] = []) {
  return cli(['worktree-audit', repo, '--base', base, ...extra], overrides, preload)
}

function removalFixture(filterAttributes = false) {
  const { root, repo, git } = fixture()
  const repository = fs.realpathSync(repo)
  const target = path.join(fs.realpathSync(root), 'disposable')
  const home = path.join(fs.realpathSync(root), 'profile')
  if (filterAttributes) {
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'tracked.txt filter=audit-fixture\n')
    git(repo, 'add', '.gitattributes')
    git(repo, 'commit', '-qm', 'filter attributes without a configured driver')
  }
  git(repo, 'worktree', 'add', '-qb', 'disposable', target)
  const head = git(repo, 'rev-parse', 'HEAD')
  const base = head
  const audit = path.join(fs.realpathSync(root), 'audit.json')
  const env = { LOFIBOT_HOME: home, GH_TOKEN: 'local-remove-fixture' }
  const saveAudit = async (flags: string[] = [], preload?: string) => {
    const result = await command(repository, base, env, preload, flags)
    expect(result.status, result.stderr).toBe(0)
    fs.writeFileSync(audit, result.stdout)
    return JSON.parse(result.stdout)
  }
  const remove = (
    targetPath = target, acknowledge = targetPath, repositoryPath = repository, extra: string[] = [], preload?: string,
  ) => cli(['worktree-remove', repositoryPath, '--audit', audit, '--target', targetPath,
    '--expect-head', head, '--base', base, '--apply', '--ack-coverage', acknowledge, ...extra], env, preload)
  return { root, repo: repository, git, target, home, head, base, audit, saveAudit, remove }
}

function digest(file: string) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

describe('read-only worktree audit', () => {
  it('pins the base and distinguishes primary, linked, dirty, detached, locked and missing registrations', async () => {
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

    const result = await command(linked, 'refs/remotes/origin/main', {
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

  it('reports unknown status when the registered index changes during inspection', async () => {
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
    const result = await command(repo, head, { AUDIT_LIVE_INDEX: index, AUDIT_REPLACEMENT_INDEX: replacement }, shim)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).worktrees).toMatchObject([
      { head, ancestry: 'merged', status: null, eligibility: 'unknown' },
    ])
    expect(digest(index)).not.toBe(before)
    expect(digest(index)).toBe(digest(replacement))
  }, 30_000)

  it('correlates only opt-in same-repository pull requests and fails closed on incomplete reads', async () => {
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
    const local = await command(repo, head, env, shim)
    expect(local.status, local.stderr).toBe(0)
    expect(fs.existsSync(requests)).toBe(false)

    const result = await command(repo, head, env, shim, ['--rune-usage', '--github-repo', 'Owner/Project'])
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

    const invalid = await command(repo, head, env, shim, ['--github-repo', 'Owner/../Project'])
    expect(invalid.status).toBe(1)
    expect(fs.readFileSync(requests, 'utf8').trim().split('\n')).toHaveLength(sent.length)
  }, 35_000)

  it('protects bound Rune projects in the selected profile and keeps other observations unknown', async () => {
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
    const local = await command(repo, head, { LOFIBOT_HOME: home })
    expect(local.status, local.stderr).toBe(0)
    expect(JSON.parse(local.stdout).worktrees.every((row: { usage: string }) => row.usage === 'unknown')).toBe(true)
    const result = await command(repo, head, { LOFIBOT_HOME: home }, undefined, ['--rune-usage'])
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

  it('leaves Rune usage unknown for aliased, malformed or concurrently replaced catalogs', async () => {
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
    const inspect = async (preload?: string) => {
      const result = await command(repo, head, { LOFIBOT_HOME: home, AUDIT_CATALOG: file, AUDIT_REPLACEMENT: replacement },
        preload, ['--rune-usage'])
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).worktrees).toMatchObject([{ usage: 'unknown', eligibility: 'unknown' }])
      expect(result.stdout + result.stderr).not.toContain('private_bound')
    }
    await inspect()
    fs.symlinkSync(replacement, file)
    await inspect()
    fs.unlinkSync(file)
    const alias = path.join(root, 'alias')
    fs.symlinkSync(repo, alias)
    fs.writeFileSync(file, valid.replace(fs.realpathSync(repo), path.join(fs.realpathSync(root), 'alias')))
    await inspect()
    fs.writeFileSync(file, valid.replace('"private_bound":1', '"private_bound":42'))
    await inspect()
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
    await inspect(shim)
    expect(fs.existsSync(replacement)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(valid)
  }, 30_000)

  it('rejects abbreviated, missing and unrelated Git objects', async () => {
    const { repo, git } = fixture()
    const head = git(repo, 'rev-parse', 'HEAD')
    const blob = git(repo, 'rev-parse', 'HEAD:tracked.txt')
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}')
    const unrelated = git(repo, 'commit-tree', tree, '-m', 'unrelated root')
    for (const base of ['HEAD', 'main', head.slice(0, 12), blob, unrelated, 'refs/remotes/origin/main', 'f'.repeat(head.length)]) {
      expect((await command(repo, base)).status, base).toBe(1)
    }
  }, 30_000)
})


describe('owner worktree removal', () => {
  it('removes only the exact audited clean linked worktree and keeps its branch', async () => {
    const { root, repo, git, target, head, saveAudit, remove } = removalFixture()
    fs.chmodSync(root, 0o1777)
    const audit = await saveAudit()
    expect(audit.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: target, revalidationToken: expect.stringMatching(/^[a-f0-9]{64}$/u) }),
    ]))
    const result = await remove()
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ path: target, head, branch: 'refs/heads/disposable' })
    expect(fs.existsSync(target)).toBe(false)
    expect(git(repo, 'rev-parse', 'refs/heads/disposable')).toBe(head)
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(target)
    expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('initial\n')
  }, 35_000)

  it('preserves ignored and untracked files that appear after audit and rejects aliases and wrong acknowledgment', async () => {
    const { root, repo, target, saveAudit, remove } = removalFixture()
    await saveAudit()
    expect((await remove(target, repo)).status).toBe(1)
    const alias = path.join(fs.realpathSync(root), 'alias')
    fs.symlinkSync(repo, alias)
    expect((await remove(target, target, alias)).status).toBe(1)
    const ignored = path.join(target, 'secret.scratch')
    const untracked = path.join(target, 'new.txt')
    fs.writeFileSync(ignored, 'keep ignored')
    expect((await remove()).status).toBe(1)
    expect(fs.readFileSync(ignored, 'utf8')).toBe('keep ignored')
    fs.unlinkSync(ignored)
    fs.writeFileSync(untracked, 'keep untracked')
    expect((await remove()).status).toBe(1)
    fs.writeFileSync(ignored, 'keep ignored')
    expect(fs.readFileSync(ignored, 'utf8')).toBe('keep ignored')
    expect(fs.readFileSync(untracked, 'utf8')).toBe('keep untracked')
  }, 35_000)

  it('preserves known recent or prior Rune protection and rejects executable Git settings', async () => {
    const { repo, git, target, home, saveAudit, remove } = removalFixture()
    await saveAudit()
    const desktop = path.join(home, 'desktop')
    fs.mkdirSync(desktop, { recursive: true })
    const projects = path.join(desktop, 'projects.json')
    fs.writeFileSync(projects, JSON.stringify({
      version: 1, projects: [{ id: 1, root: target }], conversations: { previously_bound: 1 },
    }))
    expect((await remove()).status).toBe(1)
    await saveAudit(['--rune-usage'])
    fs.unlinkSync(projects)
    expect((await remove()).status).toBe(1)
    await saveAudit()
    git(repo, 'config', 'filter.unsafe.clean', '/usr/bin/false')
    const unsafeConfig = await remove()
    expect(unsafeConfig.status).toBe(1)
    expect(unsafeConfig.stderr).toContain('Git configuration')
    expect(fs.existsSync(target)).toBe(true)
  }, 35_000)
  it('rejects a stale audit token even when the worktree is still clean', async () => {
    const { repo, git, target, saveAudit, remove } = removalFixture()
    await saveAudit()
    const index = git(target, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    const before = digest(index)
    git(target, 'update-index', '--index-version', '4')
    expect(digest(index)).not.toBe(before)
    const result = await remove()
    expect(result.status).toBe(1)
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(target)
    expect(fs.existsSync(path.join(target, 'tracked.txt'))).toBe(true)
  }, 35_000)

  it('keeps a target with a fresh or saved open PR in the audited GitHub scope', async () => {
    const { repo, target, root, saveAudit, remove } = removalFixture()
    const shim = path.join(root, 'remove-pr-fixture.mjs')
    fs.writeFileSync(shim, `
      globalThis.fetch = async input => {
        const branch = new URL(input).searchParams.get('head')?.split(':')[1]
        if (branch !== 'disposable') return Response.json([])
        return Response.json([{
          number: 19, state: 'open',
          head: { ref: branch, sha: 'f'.repeat(40), repo: { full_name: 'Owner/Project' } },
          base: { repo: { full_name: 'Owner/Project' } },
        }])
      }
    `)
    const scope = ['--github-repo', 'Owner/Project']
    await saveAudit()
    expect((await remove(target, target, repo, scope, shim)).status).toBe(1)
    const prior = await saveAudit(scope, shim)
    expect(prior.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: target, pullRequest: expect.objectContaining({ state: 'open' }) }),
    ]))
    expect((await remove(target, target, repo, scope, shim)).status).toBe(1)
    expect((await remove()).status).toBe(1)
    expect(fs.existsSync(target)).toBe(true)
  }, 35_000)

  it('rejects shared-writable or aliased config and audit files, and mutable ancestors', async () => {
    const { root, repo, target, audit, saveAudit, remove } = removalFixture()
    await saveAudit()
    const config = path.join(repo, '.git', 'config')
    for (const file of [audit, config]) {
      const mode = fs.statSync(file).mode & 0o777
      fs.chmodSync(file, 0o666)
      expect((await remove()).status).toBe(1)
      fs.chmodSync(file, mode)
      const link = path.join(root, 'alias')
      fs.linkSync(file, link)
      expect((await remove()).status).toBe(1)
      fs.unlinkSync(link)
    }
    fs.chmodSync(root, 0o777)
    expect((await remove()).status).toBe(1)
    fs.chmodSync(root, 0o700)
    expect(fs.existsSync(path.join(target, 'tracked.txt'))).toBe(true)
  }, 40_000)

  it('refuses a live config replaced with identical bytes before final validation', async () => {
    const { root, repo, target, saveAudit, remove } = removalFixture()
    await saveAudit()
    const config = path.join(repo, '.git', 'config')
    const previous = fs.statSync(config).ino
    const replacement = path.join(repo, '.git', 'same-config')
    const before = digest(config)
    fs.copyFileSync(config, replacement)
    const shim = path.join(root, 'replace-config-inode.mjs')
    fs.writeFileSync(shim, `
      import fs from 'node:fs'
      import promises from 'node:fs/promises'
      const lstat = promises.lstat
      let samples = 0
      promises.lstat = async (file, ...args) => {
        if (file === ${JSON.stringify(config)} && ++samples === 3) {
          fs.renameSync(${JSON.stringify(replacement)}, file)
        }
        return lstat(file, ...args)
      }
    `)
    const result = await remove(target, target, repo, [], shim)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Git configuration changed')
    expect(fs.statSync(config).ino).not.toBe(previous)
    expect(digest(config)).toBe(before)
    expect(fs.existsSync(target)).toBe(true)
  }, 40_000)

  it('uses the vetted config view even if live config changes at the Git launch boundary', async () => {
    const { root, repo, target, head, git, saveAudit, remove } = removalFixture(true)
    await saveAudit()
    const config = path.join(repo, '.git', 'config')
    const marker = path.join(root, 'unvetted-filter-ran')
    const hook = path.join(root, 'unvetted-filter')
    fs.writeFileSync(hook, '#!/bin/sh\n: > "' + marker + '"\ncat\n', { mode: 0o700 })
    const shim = path.join(root, 'replace-live-config.mjs')
    const unsafeConfig = '\n[filter "audit-fixture"]\n\tclean = ' + hook + '\n'
    fs.writeFileSync(shim, `
      import childProcess from 'node:child_process'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = childProcess.spawn
      childProcess.spawn = (command, args, ...options) => {
        if (args.includes('worktree') && args.includes('remove')) {
          fs.appendFileSync(${JSON.stringify(config)}, ${JSON.stringify(unsafeConfig)})
          fs.utimesSync(${JSON.stringify(path.join(target, 'tracked.txt'))}, 0, 2)
        }
        return spawn(command, args, ...options)
      }
      syncBuiltinESMExports()
    `)
    const result = await remove(target, target, repo, [], shim)
    expect(result.status, result.stderr).toBe(0)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.readFileSync(config, 'utf8')).toContain('audit-fixture')
    expect(git(repo, 'rev-parse', 'refs/heads/disposable')).toBe(head)
  }, 40_000)

  it('refuses a cross-device entry before starting Git removal', async () => {
    const { root, repo, target, saveAudit, remove } = removalFixture()
    await saveAudit()
    const leaf = path.join(target, 'tracked.txt')
    const shim = path.join(root, 'cross-device-fixture.mjs')
    fs.writeFileSync(shim, `
      import promises from 'node:fs/promises'
      const lstat = promises.lstat
      promises.lstat = async (file, ...args) => {
        const stat = await lstat(file, ...args)
        if (file === ${JSON.stringify(leaf)}) stat.dev += 1n
        return stat
      }
    `)
    const result = await remove(target, target, repo, [], shim)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cannot cross mounted filesystems')
    expect(fs.readFileSync(leaf, 'utf8')).toBe('initial\n')
  }, 40_000)

  it.skipIf(process.platform !== 'darwin')('refuses granting ACLs on tracked and Git metadata descendants before launching removal', async () => {
    const { root, repo, target, git, saveAudit, remove } = removalFixture()
    await saveAudit()
    const admin = git(target, 'rev-parse', '--absolute-git-dir')
    const marker = path.join(root, 'remove-launched')
    const shim = path.join(root, 'detect-remove-launch.mjs')
    fs.writeFileSync(shim, `
      import childProcess from 'node:child_process'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = childProcess.spawn
      childProcess.spawn = (command, args, ...options) => {
        if (args.includes('worktree') && args.includes('remove')) fs.writeFileSync(${JSON.stringify(marker)}, 'launched')
        return spawn(command, args, ...options)
      }
      syncBuiltinESMExports()
    `)
    const grantingAcl = 'everyone allow write,delete'
    for (const leaf of [path.join(target, 'tracked.txt'), path.join(admin, 'gitdir')]) {
      execFileSync('/bin/chmod', ['+a', grantingAcl, leaf])
      expect(fs.statSync(leaf).mode & 0o022).toBe(0)
      const result = await remove(target, target, repo, [], shim)
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain('restrictive filesystem ACLs')
      expect(fs.existsSync(marker)).toBe(false)
      expect(fs.existsSync(leaf)).toBe(true)
      execFileSync('/bin/chmod', ['-a', grantingAcl, leaf])
    }
  }, 40_000)

})
