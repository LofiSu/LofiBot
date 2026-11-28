import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalWorkflowVerifier, runVerificationProcess } from '../src/env/workflow-verifier-host.ts'
import { wrapBashCommand } from '../src/env/seccomp.ts'

const temporary: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-local-verification-'))
  temporary.push(source)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: source, encoding: 'utf8' }).trim()
  git('init', '-q', '--template=')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Verifier Test')
  fs.writeFileSync(path.join(source, 'answer.txt'), 'older behavior')
  git('add', 'answer.txt')
  git('commit', '-qm', 'baseline')
  const baseline = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(source, 'answer.txt'), 'expected behavior')
  git('commit', '-qam', 'candidate')
  return { source, baseline, candidate: git('rev-parse', 'HEAD') }
}

function hasSandbox() {
  try {
    const { argv } = wrapBashCommand('/usr/bin/true', { enabled: true, readIsolation: true, allowNetwork: false })
    return spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 3000 }).status === 0
  } catch { return false }
}

describe('local workflow verification host', () => {
  it('rejects relative or shell-selected commands and nonpositive timeout', () => {
    const options = { repository: 'project', source: '/tmp/project', environmentRevision: 'fixture-v1' }
    expect(() => createLocalWorkflowVerifier({ ...options, argv: ['node'] })).toThrow('absolute')
    expect(() => createLocalWorkflowVerifier({ ...options, argv: [process.execPath], timeoutMs: 0 })).toThrow('timeout')
  })

  it('refuses an unrelated commit', async () => {
    const { source } = fixture()
    const verifier = createLocalWorkflowVerifier({
      repository: 'project', source, environmentRevision: 'fixture-v1', argv: [process.execPath, '-e', ''],
    })
    await expect(verifier.verify('f'.repeat(40))).rejects.toThrow('verification checkout')
  })

  it('rejects a tool replaced at its configured path with the same size and mtime', async () => {
    const { source, baseline } = fixture()
    const tool = path.join(source, 'verify-tool')
    fs.writeFileSync(tool, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    const { atime, mtime } = fs.statSync(tool)
    const verifier = createLocalWorkflowVerifier({
      repository: 'project', source, environmentRevision: 'fixture-v1', argv: [tool],
    })
    fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n')
    fs.utimesSync(tool, atime, mtime)
    await expect(verifier.verify(baseline)).rejects.toThrow('verification environment changed')
    const updated = createLocalWorkflowVerifier({
      repository: 'project', source, environmentRevision: 'fixture-v1', argv: [tool],
    })
    expect(updated.environmentFingerprint).not.toBe(verifier.environmentFingerprint)
  })

  it('rejects a configured source alias retargeted to another checkout', async () => {
    const { source, baseline } = fixture()
    const replacement = fixture().source
    const aliases = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-verification-alias-'))
    temporary.push(aliases)
    const alias = path.join(aliases, 'repo')
    fs.symlinkSync(source, alias)
    const verifier = createLocalWorkflowVerifier({
      repository: 'project', source: alias, environmentRevision: 'fixture-v1', argv: [process.execPath],
    })
    fs.unlinkSync(alias)
    fs.symlinkSync(replacement, alias)
    await expect(verifier.verify(baseline)).rejects.toThrow('verification environment changed')
  })

  it('stops a Git-style process group before returning an abort', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-verification-process-'))
    temporary.push(root)
    const controller = new AbortController()
    const reason = new Error('workflow lease expired during Git setup')
    const childScript = `
      const fs = require('node:fs');
      fs.writeFileSync('child-ready', 'ready');
      setTimeout(() => fs.writeFileSync('child-finished', 'finished'), 700);
    `
    const command = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      fs.writeFileSync('parent-pid', String(process.pid));
      spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'inherit' });
      setInterval(() => {}, 1000);
    `
    const result = runVerificationProcess(process.execPath, ['-e', command], {
      cwd: root, env: {}, timeoutMs: 5000, maxOutputBytes: 1024, signal: controller.signal,
    }).catch(error => error)
    try {
      const deadline = Date.now() + 3000
      while (!fs.existsSync(path.join(root, 'child-ready')) && Date.now() < deadline) await delay(10)
      expect(fs.existsSync(path.join(root, 'child-ready'))).toBe(true)
      const pid = Number(fs.readFileSync(path.join(root, 'parent-pid'), 'utf8'))
      controller.abort(reason)
      expect(await result).toBe(reason)
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      await delay(750)
      expect(fs.existsSync(path.join(root, 'child-finished'))).toBe(false)
    } finally {
      controller.abort(reason)
      await result
    }
  })

  it.skipIf(!hasSandbox())('captures before/after exit outcomes from private read-only snapshots', async () => {
    const { source, baseline, candidate } = fixture()
    vi.stubEnv('LOFIBOT_TEST_VERIFIER_SECRET', 'fixture sentinel')
    const privateFile = path.join(source, 'host-only.txt')
    fs.writeFileSync(privateFile, 'fixture sentinel')
    const verifier = createLocalWorkflowVerifier({
      repository: 'project', source, environmentRevision: 'fixture-v1',
      argv: [process.execPath, '-e', `
        const fs = require('node:fs');
        const path = require('node:path');
        if (process.env.LOFIBOT_TEST_VERIFIER_SECRET) process.exit(21);
        try { fs.readFileSync(${JSON.stringify(privateFile)}); process.exit(24); } catch {}
        if (process.env.HOME === ${JSON.stringify(os.homedir())}) process.exit(22);
        fs.writeFileSync(path.join(process.env.TMPDIR, 'scratch.txt'), 'scratch');
        try { fs.writeFileSync('answer.txt', 'modified'); process.exit(23); } catch {}
        process.exit(fs.readFileSync('answer.txt', 'utf8') === 'expected behavior' ? 0 : 1);
      `],
    })
    try {
      const before = await verifier.verify(baseline)
      const after = await verifier.verify(candidate)
      expect(before).toMatchObject({ repository: 'project', commit: baseline, outcome: { kind: 'exit', code: 1 } })
      expect(after).toMatchObject({ repository: 'project', commit: candidate, outcome: { kind: 'exit', code: 0 } })
      expect(before.environmentFingerprint).toBe(verifier.environmentFingerprint)
      expect(after.commandFingerprint).toBe(verifier.commandFingerprint)
    } finally {
      expect(fs.readFileSync(path.join(source, 'answer.txt'), 'utf8')).toBe('expected behavior')
    }
  })

  it.skipIf(!hasSandbox())('kills a running verifier and removes its workspace when cancelled', async () => {
    const { source, baseline } = fixture()
    const marker = `verifier-${randomUUID()}`
    const verifier = createLocalWorkflowVerifier({
      repository: 'project', source, environmentRevision: 'fixture-v1',
      argv: [process.execPath, '-e', `
        const fs = require('node:fs');
        const path = require('node:path');
        fs.writeFileSync(path.join(process.env.TMPDIR, ${JSON.stringify(marker)}), 'started');
        setInterval(() => {}, 1000);
      `],
    })
    const controller = new AbortController()
    const reason = new Error('workflow lease expired')
    const outcome = verifier.verify(baseline, controller.signal).then(
      value => ({ value }), error => ({ error }),
    )
    const tempRoot = process.platform === 'linux' ? '/var/tmp' : os.tmpdir()
    let workspace: string | undefined
    try {
      const deadline = Date.now() + 4000
      while (!workspace && Date.now() < deadline) {
        workspace = fs.readdirSync(tempRoot).filter(name => name.startsWith('lofibot-workflow-'))
          .map(name => path.join(tempRoot, name))
          .find(dir => fs.existsSync(path.join(dir, 'scratch', marker)))
        if (!workspace) await delay(20)
      }
      expect(workspace).toBeDefined()
      controller.abort(reason)
      expect(await Promise.race([outcome, delay(1000, { pending: true })])).toEqual({ error: reason })
      expect(fs.existsSync(workspace!)).toBe(false)
    } finally {
      controller.abort(reason)
    }
  }, 7000)

  it.skipIf(!hasSandbox())('distinguishes timeout, signal, excessive output and missing executable from an exit', async () => {
    const { source, baseline } = fixture()
    const common = { repository: 'project', source, environmentRevision: 'fixture-v1' }
    const timeout = createLocalWorkflowVerifier({
      ...common, argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], timeoutMs: 500,
    })
    const signal = createLocalWorkflowVerifier({ ...common, argv: [process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'] })
    const excessive = createLocalWorkflowVerifier({
      ...common, argv: [process.execPath, '-e', 'process.stdout.write("x".repeat(1024 * 1024))'],
    })
    const missing = createLocalWorkflowVerifier({ ...common, argv: ['/usr/bin/lofibot-fixture-missing'] })
    await expect(timeout.verify(baseline)).resolves.toMatchObject({ outcome: { kind: 'timeout' } })
    await expect(signal.verify(baseline)).resolves.toMatchObject({ outcome: { kind: 'signal' } })
    await expect(excessive.verify(baseline)).resolves.toMatchObject({ outcome: { kind: 'execution-error' } })
    await expect(missing.verify(baseline)).resolves.toMatchObject({ outcome: { kind: 'execution-error' } })
  }, 10_000)
})
