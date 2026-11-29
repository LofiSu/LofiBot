import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { planShipping } from '../src/env/workflow-shipping-plan.ts'

const repository = 'Owner/Project'
const main = { repository, ref: 'refs/heads/main', sha: 'a'.repeat(40) }

function pull(number: number, dependsOn: number | null, base = main, headSha = (number + 10).toString(16).repeat(40)) {
  return {
    number, dependsOn, state: 'open', draft: false, author: 'developer',
    head: { repository, ref: 'refs/heads/change-' + number, sha: headSha },
    base,
    ci: { result: 'pass', head: headSha, base: base.sha, evidence: ['ci:' + number] },
    verification: {
      kind: 'actual-user-path', verifier: 'reviewer', verdict: 'pass', head: headSha, base: base.sha,
      evidence: ['fixture:' + number],
    },
  }
}

function manifest(...pullRequests: unknown[]) {
  return { version: 1, repository, target: { ref: main.ref, sha: main.sha }, pullRequests }
}

describe('manifest-scoped shipping planner', () => {
  it('returns only the contiguous verified prefix and nominates the bottom PR', () => {
    const bottom = pull(1, null)
    const next = pull(2, 1, bottom.head)
    const gap = pull(3, 2, next.head)
    const above = pull(4, 3, gap.head)
    const plan = planShipping(manifest(bottom, {
      ...next, verification: { ...next.verification, verdict: 'pass-with-notes', notes: 'One harmless warning.' },
    }, { ...gap, verification: null }, above))
    expect(plan).toMatchObject({
      scope: 'owner-manifest', ceiling: 2,
      nextCandidate: { number: 1, head: bottom.head.sha, base: main.sha },
      blockedAt: { number: 3, reason: 'missing-user-verdict' },
      waiting: [4],
    })
    expect(plan.verifiedRun).toEqual([
      expect.objectContaining({ number: 1, verdict: 'pass', verifier: 'reviewer', ciEvidence: ['ci:1'], userEvidence: ['fixture:1'] }),
      expect.objectContaining({ number: 2, verdict: 'pass-with-notes', verifier: 'reviewer' }),
    ])
  })

  it('requires the bottom remaining PR to target pinned main after a declared merge', () => {
    const merged = { ...pull(1, null), state: 'merged' }
    const stacked = pull(2, 1, merged.head)
    expect(planShipping(manifest({ ...merged, draft: true }, pull(2, 1)))).toMatchObject({
      nextCandidate: null, blockedAt: { number: 1, reason: 'draft' },
    })
    expect(planShipping(manifest(merged, stacked))).toMatchObject({
      merged: [1], nextCandidate: null, blockedAt: { number: 2, reason: 'wrong-base' },
    })
    const retargeted = pull(2, 1, main)
    expect(planShipping(manifest(merged, { ...retargeted, verification: stacked.verification }))).toMatchObject({
      nextCandidate: null, blockedAt: { number: 2, reason: 'stale-user-verdict' },
    })
    expect(planShipping(manifest(merged, retargeted))).toMatchObject({
      merged: [1], ceiling: 2, nextCandidate: { number: 2, head: retargeted.head.sha, base: main.sha },
    })
  })

  it.each([
    ['draft', (row: ReturnType<typeof pull>) => ({ ...row, draft: true }), 'draft'],
    ['CI only', (row: ReturnType<typeof pull>) => ({ ...row, verification: null }), 'missing-user-verdict'],
    ['relabelled CI evidence', (row: ReturnType<typeof pull>) => ({
      ...row, verification: { ...row.verification, evidence: row.ci.evidence },
    }), 'missing-distinct-user-evidence'],
    ['self verdict', (row: ReturnType<typeof pull>) => ({ ...row, verification: { ...row.verification, verifier: 'Developer' } }), 'author-verdict'],
    ['stale verdict head', (row: ReturnType<typeof pull>) => ({ ...row, verification: { ...row.verification, head: 'e'.repeat(40) } }), 'stale-user-verdict'],
    ['stale CI base', (row: ReturnType<typeof pull>) => ({ ...row, ci: { ...row.ci, base: 'e'.repeat(40) } }), 'stale-ci'],
    ['stale target', (row: ReturnType<typeof pull>) => ({ ...row, base: { ...row.base, sha: 'e'.repeat(40) } }), 'wrong-base'],
    ['CI failed', (row: ReturnType<typeof pull>) => ({ ...row, ci: { ...row.ci, result: 'fail' } }), 'ci-not-passing'],
    ['user verdict failed', (row: ReturnType<typeof pull>) => ({ ...row, verification: { ...row.verification, verdict: 'fail' } }), 'user-verdict-failed'],
    ['dependency gap', (row: ReturnType<typeof pull>) => ({ ...row, dependsOn: 99 }), 'wrong-dependency'],
  ])('blocks on %s and does not promote an upper verdict', (_case, mutate, reason) => {
    const bottom = pull(1, null)
    const above = pull(2, 1, bottom.head)
    expect(planShipping(manifest(mutate(bottom), above))).toMatchObject({
      nextCandidate: null, ceiling: null, verifiedRun: [], waiting: [2], blockedAt: { number: 1, reason },
    })
  })

  it('blocks an open pull request with identical commits despite valid independent evidence', () => {
    const empty = pull(1, null, main, main.sha)
    expect(planShipping(manifest(empty, pull(2, 1, empty.head)))).toMatchObject({
      verifiedRun: [], nextCandidate: null, waiting: [2],
      blockedAt: { number: 1, reason: 'identical-head-and-base' },
    })
  })

  it('rejects malformed data, forks, repeated PRs, and ambiguous head refs', () => {
    const bottom = pull(1, null)
    const fork = { ...bottom, head: { ...bottom.head, repository: 'Someone/Fork' } }
    expect(() => planShipping(manifest(fork))).toThrow(/repository/)
    expect(() => planShipping(manifest(bottom, { ...pull(2, 1, bottom.head), number: 1 }))).toThrow(/duplicate/)
    expect(() => planShipping(manifest(bottom, { ...pull(2, 1), head: { ...bottom.head, sha: 'c'.repeat(40) } }))).toThrow(/duplicate/)
    expect(() => planShipping(manifest(bottom, pull(2, 1, bottom.head, bottom.head.sha)))).toThrow(/duplicate/)
    expect(() => planShipping(manifest({ ...bottom, head: { ...bottom.head, sha: 'abc' } }))).toThrow(/commit/)
    expect(() => planShipping(manifest({ ...bottom, head: { ...bottom.head, ref: 'refs/heads/../main' } }))).toThrow(/ref/)
    expect(() => planShipping(manifest({ ...bottom, verification: { ...bottom.verification, verdict: 'pass-with-notes' } }))).toThrow(/notes/)
    expect(() => planShipping(manifest({ ...bottom, verification: { ...bottom.verification, evidence: [] } }))).toThrow(/evidence/)
  })
})

const temporary: string[] = []

function fixtureDirectory(name: string) {
  const root = fs.realpathSync(process.env.SHIPPING_FIXTURE_ROOT ?? os.tmpdir())
  const directory = fs.mkdtempSync(path.join(root, `lofibot-shipping-${name}-`))
  temporary.push(directory)
  return directory
}
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function cli(file: string, home: string, options: string[] = [], env: NodeJS.ProcessEnv = {}, preload?: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['--import', 'tsx', ...(preload ? ['--import', preload] : []),
      'src/cli/main.ts', 'workflow', 'shipping-plan', file, ...options], {
      cwd: process.cwd(), env: { ...process.env, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1', ...env },
      encoding: 'utf8', timeout: 20_000,
    }, (error, stdout, stderr) => {
      resolve({ status: !error ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}

it('reads a bounded owner manifest from the CLI without creating runtime state', async () => {
  const dir = fixtureDirectory('plan')
  const home = path.join(dir, 'absent-runtime')
  const file = path.join(dir, 'shipping.json')
  const original = JSON.stringify(manifest(pull(1, null)))
  fs.writeFileSync(file, original, { mode: 0o600 })
  const result = await cli(file, home)
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ scope: 'owner-manifest', nextCandidate: { number: 1 } })
  expect(fs.existsSync(home)).toBe(false)
  expect(fs.readFileSync(file, 'utf8')).toBe(original)
  const alias = path.join(dir, 'alias.json')
  fs.symlinkSync(file, alias)
  expect((await cli(alias, home)).status).toBe(1)
  fs.chmodSync(file, 0o666)
  expect((await cli(file, home)).status).toBe(1)
  fs.chmodSync(file, 0o600)
  fs.writeFileSync(file, ' '.repeat(128 * 1024 + 1))
  expect((await cli(file, home)).status).toBe(1)
}, 30_000)


it.skipIf(process.platform !== 'darwin')('rejects a manifest with a macOS granting ACL despite its safe mode', async () => {
  const dir = fixtureDirectory('acl')
  const file = path.join(dir, 'shipping.json')
  const home = path.join(dir, 'absent-home')
  fs.writeFileSync(file, JSON.stringify(manifest(pull(1, null))), { mode: 0o600 })
  execFileSync('/bin/chmod', ['+a', 'everyone allow write,append', file])
  expect(fs.statSync(file).mode & 0o022).toBe(0)
  const result = await cli(file, home)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('restrictive filesystem ACLs')
  expect(result.stdout).toBe('')
  expect(fs.existsSync(home)).toBe(false)
  execFileSync('/bin/chmod', ['-a', 'everyone allow write,append', file])
  execFileSync('/bin/chmod', ['+a', 'everyone deny write,append', file])
  const restrictive = await cli(file, home)
  expect(restrictive.status, restrictive.stderr).toBe(0)
}, 30_000)

it('rejects writable and aliased ancestors even with an owner-only manifest', async () => {
  const dir = fixtureDirectory('ancestors')
  const parent = path.join(dir, 'parent')
  const nested = path.join(parent, 'nested')
  fs.mkdirSync(nested, { recursive: true, mode: 0o700 })
  const file = path.join(nested, 'shipping.json')
  const home = path.join(dir, 'absent-home')
  fs.writeFileSync(file, JSON.stringify(manifest(pull(1, null))), { mode: 0o600 })
  const initial = await cli(file, home)
  expect(initial.status, initial.stderr).toBe(0)
  fs.chmodSync(parent, 0o777)
  const mutable = await cli(file, home)
  expect(mutable.status).toBe(1)
  expect(mutable.stderr).toContain('trusted directory ancestry')
  fs.chmodSync(parent, 0o700)
  const alias = path.join(dir, 'aliased-parent')
  fs.symlinkSync(parent, alias)
  const aliased = await cli(path.join(alias, 'nested', 'shipping.json'), home)
  expect(aliased.status).toBe(1)
  expect(aliased.stderr).toContain('trusted directory ancestry')
  expect(fs.existsSync(home)).toBe(false)
}, 30_000)

it.skipIf(process.platform !== 'darwin')('rejects a macOS granting ACL on an intermediate directory', async () => {
  const dir = fixtureDirectory('ancestor-acl')
  const parent = path.join(dir, 'parent')
  const nested = path.join(parent, 'nested')
  fs.mkdirSync(nested, { recursive: true, mode: 0o700 })
  const file = path.join(nested, 'shipping.json')
  const home = path.join(dir, 'absent-home')
  fs.writeFileSync(file, JSON.stringify(manifest(pull(1, null))), { mode: 0o600 })
  execFileSync('/bin/chmod', ['+a', 'everyone allow add_file,delete_child', parent])
  expect(fs.statSync(parent).mode & 0o022).toBe(0)
  const result = await cli(file, home)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('restrictive filesystem ACLs')
  expect(result.stdout).toBe('')
  expect(fs.existsSync(home)).toBe(false)
}, 30_000)

it('withholds the plan when an ancestor is replaced during the read', async () => {
  const dir = fixtureDirectory('ancestor-drift')
  const parent = path.join(dir, 'parent')
  const saved = path.join(dir, 'original-parent')
  fs.mkdirSync(parent, { mode: 0o700 })
  const file = path.join(parent, 'shipping.json')
  const contents = JSON.stringify(manifest(pull(1, null)))
  fs.writeFileSync(file, contents, { mode: 0o600 })
  const shim = path.join(dir, 'ancestor-drift.mjs')
  fs.writeFileSync(shim, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const lstat = fs.lstatSync
    let samples = 0
    fs.lstatSync = (file, ...options) => {
      if (file === ${JSON.stringify(parent)} && ++samples === 2) {
        fs.renameSync(file, ${JSON.stringify(saved)})
        fs.mkdirSync(file, { mode: 0o700 })
        fs.renameSync(${JSON.stringify(path.join(saved, 'shipping.json'))}, ${JSON.stringify(file)})
      }
      return lstat(file, ...options)
    }
    syncBuiltinESMExports()
  `)
  const result = await cli(file, path.join(dir, 'absent-home'), [], {}, shim)
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('directory changed while reading')
  expect(result.stdout).toBe('')
  expect(fs.readFileSync(file, 'utf8')).toBe(contents)
}, 30_000)

function githubFixture(failure?: string) {
  const dir = fixtureDirectory('github')
  const file = path.join(dir, 'shipping.json')
  const log = path.join(dir, 'observed.ndjson')
  const shim = path.join(dir, 'fixture.mjs')
  const merged = { ...pull(1, null), state: 'merged' }
  const bottom = pull(2, 1)
  const next = pull(3, 2, bottom.head)
  const gap = pull(4, 3, next.head)
  const candidate = failure === 'manifest-gap' ? { ...bottom, verification: null } : bottom
  fs.writeFileSync(file, JSON.stringify(manifest(merged, candidate, next, { ...gap, verification: null })), { mode: 0o600 })
  fs.writeFileSync(shim, `
    import fs from 'node:fs'
    import childProcess from 'node:child_process'
    import path from 'node:path'
    import { syncBuiltinESMExports } from 'node:module'
    const append = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n')
    const failure = ${JSON.stringify(failure ?? '')}
    const pulls = ${JSON.stringify([merged, bottom, next])}
    const spawn = childProcess.spawn
    childProcess.spawn = (program, args, options) => {
      if (path.basename(program) !== 'gh') return spawn(program, args, options)
      append({ gh: args, host: options.env.GH_HOST })
      const stdout = failure === 'gh-oversize' ? 'x'.repeat(5500) : 'fixture-token'
      const script = 'process.stdout.write(' + JSON.stringify(stdout) + ')' +
        (failure === 'gh-nonzero' ? '; process.exit(7)' : '')
      return spawn(process.execPath, ['-e', script], options)
    }
    syncBuiltinESMExports()
    let mainReads = 0
    globalThis.fetch = async (url, request) => {
      const destination = new URL(url)
      append({ host: destination.host, path: destination.pathname, method: request.method, redirect: request.redirect,
        authenticated: request.headers.Authorization === 'Bearer fixture-token' })
      if (destination.pathname === '/repos/owner/project') {
        if (failure === 'redirect') return new Response('', { status: 302 })
        return Response.json({ full_name: failure === 'repository' ? 'Other/Project' : 'Owner/Project' })
      }
      if (destination.pathname.endsWith('/git/ref/heads/main')) {
        mainReads += 1
        const changed = failure === 'main' || (failure === 'late-main' && mainReads === 2)
        return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: changed ? 'f'.repeat(40) : 'a'.repeat(40) } })
      }
      const number = Number(destination.pathname.split('/').at(-1))
      const row = pulls.find(pull => pull.number === number)
      if (!row) throw new Error('fixture requested an unverified PR')
      if (number === 3 && failure === 'truncated') {
        return new Response('[{"number":3', { headers: { 'content-type': 'application/json' } })
      }
      if (number === 3 && failure === 'oversize') {
        return Response.json({ filler: 'x'.repeat(600 * 1024) })
      }
      const changed = number === 3 ? failure : ''
      const observation = revision => ({
        repo: { full_name: revision.repository }, ref: revision.ref.slice('refs/heads/'.length), sha: revision.sha,
      })
      const head = observation(row.head)
      const base = observation(row.base)
      if (changed === 'head') head.sha = 'f'.repeat(40)
      if (changed === 'base') base.sha = 'f'.repeat(40)
      if (changed === 'fork') head.repo.full_name = 'Other/Fork'
      if (changed === 'base-repo') base.repo.full_name = 'Other/Project'
      if (changed === 'head-ref') head.ref = 'unrelated'
      if (changed === 'base-ref') base.ref = 'unrelated'
      return Response.json({
        number: changed === 'number' ? number + 1 : number,
        state: row.state === 'merged' || changed === 'closed' ? 'closed' : 'open',
        merged: row.state === 'merged' && failure !== 'unmerged-prefix',
        draft: changed === 'draft',
        user: { login: changed === 'author' ? 'reviewer' : row.author },
        head, base,
      })
    }
  `)
  const run = (verify: boolean) => cli(file, path.join(dir, 'absent-home'), verify ? ['--verify-github'] : [], {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_HOST: 'unrelated.invalid',
  }, shim)
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  return { run, calls }
}

it('leaves the default offline and confirms only the scoped stack when requested', async () => {
  const fixture = githubFixture()
  const offline = await fixture.run(false)
  expect(offline.status, offline.stderr).toBe(0)
  expect(JSON.parse(offline.stdout)).not.toHaveProperty('github')
  expect(fixture.calls()).toEqual([])
  const verified = await fixture.run(true)
  expect(verified.status, verified.stderr).toBe(0)
  expect(JSON.parse(verified.stdout)).toMatchObject({
    scope: 'owner-manifest', nextCandidate: { number: 2 }, ceiling: 3,
    github: { status: 'confirmed', repository: 'owner/project', main: main.sha, observedPullRequests: [1, 2, 3] },
  })
  expect(fixture.calls()[0]).toEqual({ gh: ['auth', 'token', '--hostname', 'github.com'], host: 'github.com' })
  const requests = fixture.calls().slice(1)
  expect(requests.map(request => request.path)).toEqual([
    '/repos/owner/project', '/repos/owner/project/git/ref/heads/main',
    '/repos/owner/project/pulls/1', '/repos/owner/project/pulls/2', '/repos/owner/project/pulls/3',
    '/repos/owner/project/git/ref/heads/main',
  ])
  for (const request of requests) expect(request).toMatchObject({
    host: 'api.github.com', method: 'GET', redirect: 'error', authenticated: true,
  })
  expect(verified.stdout).not.toContain('fixture-token')
}, 30_000)

it('does not ask GitHub to promote an unverified manifest', async () => {
  const fixture = githubFixture('manifest-gap')
  const result = await fixture.run(true)
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    nextCandidate: null, blockedAt: { number: 2, reason: 'missing-user-verdict' }, github: { status: 'not-needed' },
  })
  expect(fixture.calls()).toEqual([])
}, 30_000)

it.each([
  ['main', 'main-mismatch'], ['late-main', 'main-mismatch'], ['repository', 'repository-mismatch'],
  ['fork', 'pull-request-mismatch'], ['base-repo', 'pull-request-mismatch'],
  ['head', 'pull-request-mismatch'], ['base', 'pull-request-mismatch'],
  ['head-ref', 'pull-request-mismatch'], ['base-ref', 'pull-request-mismatch'], ['number', 'pull-request-mismatch'],
  ['draft', 'pull-request-mismatch'], ['closed', 'pull-request-mismatch'], ['author', 'pull-request-mismatch'],
  ['unmerged-prefix', 'pull-request-mismatch'],
  ['truncated', 'unavailable'], ['oversize', 'unavailable'], ['redirect', 'unavailable'],
  ['gh-nonzero', 'unavailable'], ['gh-oversize', 'unavailable'],
])('withholds the candidate for a %s observation failure', async (failure, reason) => {
  const fixture = githubFixture(failure)
  const result = await fixture.run(true)
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: 'owner-manifest', nextCandidate: null, github: { status: 'unknown', reason },
  })
  expect(result.stdout + result.stderr).not.toContain('fixture-token')
  if (failure.startsWith('gh-')) expect(fixture.calls()).toHaveLength(1)
}, 30_000)
