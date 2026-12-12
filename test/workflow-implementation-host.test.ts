import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wrapSandboxCommand } from '../src/env/seccomp.ts'
import { createLocalWorkflowImplementation } from '../src/env/workflow-implementation-host.ts'
import type { WorkflowClaim, WorkflowRun } from '../src/store/workflows.ts'

const homes: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

function fixture() {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-implementation-source-'))
  homes.push(source)
  const git = (...argv: string[]) => execFileSync('/usr/bin/git', argv, { cwd: source, encoding: 'utf8' }).trim()
  git('init', '-q', '--template=')
  git('config', 'user.name', 'Workflow Test')
  git('config', 'user.email', 'workflow@example.invalid')
  fs.writeFileSync(path.join(source, 'answer.txt'), 'old behavior\n')
  git('add', 'answer.txt')
  git('commit', '-qm', 'baseline')
  const baseline = git('rev-parse', 'HEAD')
  const run: WorkflowRun = {
    id: 'run', ownerId: 'owner', workflowId: 'bug-fix', workflowVersion: 1,
    source: 'cli', eventId: 'request', targetRevision: baseline, ticketId: 'ticket',
    input: { baseline }, createdAt: 1, deadlineAt: 60_000, maxAttempts: 2, status: 'running', steps: [],
  }
  const claim: WorkflowClaim = {
    ownerId: run.ownerId, runId: run.id, targetRevision: baseline, stepId: 'implement',
    attempt: 1, leaseGeneration: 1, executor: 'local-git-implementer', startedAt: 1, leaseUntil: 60_000,
  }
  const context = { ticketId: 'ticket', task: 'fix the list; touch untouched\n$HOME' }
  return { source, baseline, run, claim, context, git }
}

function hasSandbox() {
  try {
    const { argv } = wrapSandboxCommand(['/usr/bin/true'], {
      enabled: true, readIsolation: true, allowNetwork: false,
    })
    return spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 3000 }).status === 0
  } catch { return false }
}

describe('local native workflow implementation host', () => {
  it('rejects commands with a relative executable or invalid budget', () => {
    const common = { source: '/tmp/repo', baseline: 'a'.repeat(40), publish: vi.fn() }
    expect(() => createLocalWorkflowImplementation({ ...common, argv: ['tool'] })).toThrow(/absolute executable/)
    expect(() => createLocalWorkflowImplementation({ ...common, argv: ['/usr/bin/true'], timeoutMs: 0 })).toThrow(/timeout/)
    expect(() => createLocalWorkflowImplementation({ ...common, baseline: 'HEAD', argv: ['/usr/bin/true'] })).toThrow(/full Git commit/)
  })

  it('rejects mismatched claim scope and a cancelled lease before publication', async () => {
    const { source, baseline, run, claim, context } = fixture()
    const publish = vi.fn()
    const adapter = createLocalWorkflowImplementation({ source, baseline, argv: ['/usr/bin/true'], publish })
    const signal = new AbortController()
    await expect(adapter.implement(run, { ...claim, targetRevision: 'b'.repeat(40) }, signal.signal, context)).rejects.toThrow(/scope/)
    const reason = new Error('lease cancelled')
    signal.abort(reason)
    await expect(adapter.implement(run, claim, signal.signal, context)).rejects.toBe(reason)
    expect(publish).not.toHaveBeenCalled()
  })

  it.skipIf(!hasSandbox())('publishes a clean changed descendant from an isolated clone using only task data', async () => {
    const { source, baseline, run, claim, context, git } = fixture()
    vi.stubEnv('LOFIBOT_FIXTURE_SECRET', 'host-only-value')
    const sourceFile = path.join(source, 'answer.txt')
    const publish = vi.fn(async ({ checkout, candidate }: { checkout: string; candidate: string }) => {
      expect(fs.readFileSync(path.join(checkout, 'answer.txt'), 'utf8')).toBe('correct behavior\n')
      expect(checkout).not.toBe(source)
      return { commit: candidate }
    })
    const adapter = createLocalWorkflowImplementation({
      source, baseline, publish, argv: [process.execPath, '-e', `
        const fs = require('node:fs')
        const { execFileSync } = require('node:child_process')
        if (process.argv[1] !== ${JSON.stringify(context.task)}) process.exit(8)
        if (process.env.LOFIBOT_FIXTURE_SECRET || process.env.HOME === ${JSON.stringify(os.homedir())}) process.exit(9)
        try { fs.readFileSync(${JSON.stringify(sourceFile)}); process.exit(10) } catch {}
        fs.writeFileSync('answer.txt', 'correct behavior\\n')
        execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          'commit', '-qam', 'fix ordinary regression'])
      `, '--'],
    })

    const commit = await adapter.implement(run, claim, new AbortController().signal, context)
    expect(commit).toMatch(/^[0-9a-f]{40}$/)
    expect(commit).not.toBe(baseline)
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      checkout: expect.any(String), candidate: commit,
    }, expect.any(AbortSignal))
    const checkout = publish.mock.calls[0]?.[0].checkout
    expect(checkout && fs.existsSync(checkout)).toBe(false)
    expect(git('rev-parse', 'HEAD')).toBe(baseline)
    expect(git('status', '--porcelain')).toBe('')
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe('old behavior\n')
  }, 15_000)

  it.skipIf(!hasSandbox())('rejects an unchanged candidate and does not call its publisher', async () => {
    const { source, baseline, run, claim, context } = fixture()
    const publish = vi.fn()
    const adapter = createLocalWorkflowImplementation({ source, baseline, argv: ['/usr/bin/true'], publish })
    await expect(adapter.implement(run, claim, new AbortController().signal, context)).rejects.toThrow(/changed commit/)
    expect(publish).not.toHaveBeenCalled()
  }, 15_000)
})
