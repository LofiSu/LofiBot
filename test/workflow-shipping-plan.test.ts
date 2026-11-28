import { execFile } from 'node:child_process'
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
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function cli(file: string, home: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'workflow', 'shipping-plan', file], {
      cwd: process.cwd(), env: { ...process.env, LOFIBOT_HOME: home, NODE_NO_WARNINGS: '1' },
      encoding: 'utf8', timeout: 20_000,
    }, (error, stdout, stderr) => {
      resolve({ status: !error ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}

it('reads a bounded owner manifest from the CLI without creating runtime state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-shipping-plan-'))
  temporary.push(dir)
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
