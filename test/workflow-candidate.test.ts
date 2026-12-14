import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkflowCandidateStore } from '../src/env/workflow-candidate.ts'
import { createLocalWorkflowVerifier } from '../src/env/workflow-verifier-host.ts'
import { wrapBashCommand } from '../src/env/seccomp.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-candidate-test-'))
  roots.push(root)
  const source = path.join(root, 'source')
  const checkout = path.join(root, 'implementation')
  const stateDirectory = path.join(root, 'state')
  fs.mkdirSync(source)
  fs.mkdirSync(stateDirectory, { mode: 0o700 })
  git(source, 'init', '-q', '--template=')
  fs.writeFileSync(path.join(source, 'answer.txt'), 'old')
  git(source, 'add', '.')
  const commit = (cwd: string, message: string) => {
    git(cwd, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', message)
    return git(cwd, 'rev-parse', 'HEAD')
  }
  const baseline = commit(source, 'baseline')
  git(root, 'clone', '-q', '--no-local', '--template=', source, checkout)
  fs.writeFileSync(path.join(checkout, 'answer.txt'), 'new')
  git(checkout, 'add', '.')
  const candidate = commit(checkout, 'candidate')
  return { root, source, checkout, stateDirectory, baseline, candidate, commit }
}

function hasSandbox() {
  try {
    const { argv } = wrapBashCommand('/usr/bin/true', { enabled: true, readIsolation: true, allowNetwork: false })
    return spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 3000 }).status === 0
  } catch { return false }
}

describe('workflow candidate transfer', () => {
  it('persists exact candidates across store instances without changing configured source', async () => {
    const { source, checkout, stateDirectory, baseline, candidate } = fixture()
    const options = { repository: 'project', source, stateDirectory, baseline }
    const store = createWorkflowCandidateStore(options)
    const stored = await store.publish({ checkout, candidate })
    expect(stored).toEqual({ commit: candidate, bundleDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await store.publish({ checkout, candidate })).toEqual(stored)
    fs.rmSync(checkout, { recursive: true })
    const reopened = createWorkflowCandidateStore(options)
    expect(await reopened.resolve(candidate)).toBeInstanceOf(Buffer)
    expect(await createWorkflowCandidateStore({ ...options, repository: 'other' }).resolve(candidate)).toBeUndefined()
    expect(git(source, 'rev-parse', 'HEAD')).toBe(baseline)
    expect(() => git(source, 'cat-file', '-e', `${candidate}^{commit}`)).toThrow()
  })

  it('rejects an unrelated history and detects artifact corruption', async () => {
    const { source, checkout, stateDirectory, baseline, candidate, commit } = fixture()
    const store = createWorkflowCandidateStore({ repository: 'project', source, stateDirectory, baseline })
    await store.publish({ checkout, candidate })
    git(checkout, 'checkout', '--orphan', 'unrelated')
    const unrelated = commit(checkout, 'unrelated')
    await expect(store.publish({ checkout, candidate: unrelated })).rejects.toThrow('descendant')
    const bundle = fs.readdirSync(stateDirectory, { recursive: true }).find(name => String(name).endsWith('.bundle'))
    expect(bundle).toBeDefined()
    fs.appendFileSync(path.join(stateDirectory, String(bundle)), 'corruption')
    await expect(store.resolve(candidate)).rejects.toThrow('digest')
  })

  it.skipIf(!hasSandbox())('verifies a candidate after its authoring checkout is gone', async () => {
    const { source, checkout, stateDirectory, baseline, candidate } = fixture()
    const options = { repository: 'project', source, stateDirectory, baseline }
    await createWorkflowCandidateStore(options).publish({ checkout, candidate })
    fs.rmSync(checkout, { recursive: true })
    const store = createWorkflowCandidateStore(options)
    const verifier = createLocalWorkflowVerifier({
      ...options, environmentRevision: 'fixture-v1',
      argv: [process.execPath, '-e', 'process.exit(require("node:fs").readFileSync("answer.txt", "utf8") === "new" ? 0 : 1)'],
      candidateTransfer: { baseline, resolve: store.resolve },
    })
    const before = await verifier.verify(baseline)
    const after = await verifier.verify(candidate)
    expect(before).toMatchObject({ commit: baseline, outcome: { kind: 'exit', code: 1 } })
    expect(after).toMatchObject({ commit: candidate, outcome: { kind: 'exit', code: 0 } })
    expect(after.environmentFingerprint).toBe(before.environmentFingerprint)
    expect(git(source, 'rev-parse', 'HEAD')).toBe(baseline)
  })
})
