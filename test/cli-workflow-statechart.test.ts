import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'

it('checks a statechart locally and reports shortest counterexample paths', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-statechart-'))
  try {
    const file = path.join(home, 'model.json')
    const run = (...args: string[]) => spawnSync(process.execPath, [
      '--import', 'tsx', 'src/cli/main.ts', 'workflow', 'statechart', file, ...args,
    ], { encoding: 'utf8', timeout: 15_000, env: {
      PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
    } })
    const start = { from: 'queued', event: 'claim', to: 'running' }
    const finish = { from: 'running', event: 'finish', to: 'done' }
    const unsafe = { from: 'queued', event: 'unexpected', to: 'stuck' }
    const model = { version: 1, initial: 'queued', states: ['queued', 'running', 'done', 'stuck'],
      terminal: ['done'], transitions: [start, finish], mustReach: ['done'], mustAvoid: ['stuck'], mustTerminate: true }
    fs.writeFileSync(file, JSON.stringify(model))
    const passed = run()
    expect(passed.status, passed.stderr).toBe(0)
    expect(JSON.parse(passed.stdout)).toMatchObject({ ok: true, reached: ['queued', 'running', 'done'], violations: [],
      diagram: expect.stringContaining('state2 --> state3: finish'), digest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    const traceFile = path.join(home, 'trace.json')
    const trace = (transitions: typeof model.transitions, completed = true) => {
      fs.writeFileSync(traceFile, JSON.stringify({ version: 1, completed, transitions }))
      return run('--trace', traceFile)
    }
    const completed = trace([start, finish])
    expect(completed.status, completed.stderr).toBe(0)
    expect(JSON.parse(completed.stdout)).toMatchObject({
      ok: true, trace: { ok: true, checked: 2, state: 'done', digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    })
    const mismatch = trace([start, unsafe])
    expect(mismatch.status, mismatch.stderr).toBe(1)
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ ok: false, trace: {
      ok: false, checked: 1, state: 'running', failure: { kind: 'discontinuous-trace', index: 1, observed: unsafe },
    } })
    const undeclared = trace([start, { ...finish, event: 'unknown' }])
    expect(undeclared.status, undeclared.stderr).toBe(1)
    expect(JSON.parse(undeclared.stdout)).toMatchObject({
      trace: { failure: { kind: 'undeclared-transition', index: 1 } },
    })
    const partial = trace([start], false)
    expect(partial.status, partial.stderr).toBe(0)
    expect(JSON.parse(partial.stdout)).toMatchObject({ trace: { ok: true, checked: 1, state: 'running' } })
    const earlyEnd = trace([start])
    expect(earlyEnd.status, earlyEnd.stderr).toBe(1)
    expect(JSON.parse(earlyEnd.stdout)).toMatchObject({
      trace: { failure: { kind: 'completed-outside-terminal', index: 1 } },
    })
    fs.writeFileSync(file, JSON.stringify({ ...model, transitions: [
      start, { from: 'running', event: 'failure', to: 'stuck' }, unsafe,
    ] }))
    const failed = run()
    expect(failed.status, failed.stderr).toBe(1)
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, violations: [
      { kind: 'unreachable-target', target: 'done' },
      { kind: 'forbidden-state', target: 'stuck', path: [unsafe] },
      { kind: 'deadlock', target: 'stuck', path: [unsafe] },
    ] })
    const retry = { from: 'running', event: 'retry', to: 'retrying' }
    const resume = { from: 'retrying', event: 'resume', to: 'running' }
    fs.writeFileSync(file, JSON.stringify({ ...model, states: [...model.states, 'retrying'],
      transitions: [...model.transitions, retry, resume, { from: 'stuck', event: 'loop', to: 'stuck' }],
    }))
    const looping = run()
    expect(looping.status).toBe(1)
    expect(JSON.parse(looping.stdout)).toMatchObject({ ok: false, violations: [
      { kind: 'nonterminating-cycle', target: 'running', path: [start], cycle: [retry, resume] },
    ] })
    fs.writeFileSync(file, JSON.stringify({ ...model, mustAvoid: undefined }))
    expect(run().status).toBe(0)
    fs.writeFileSync(file, JSON.stringify({ ...model, mustAvoid: null }))
    expect(run().stderr).toContain('invalid version 1 statechart')
    fs.writeFileSync(file, JSON.stringify({ ...model, transitions: [{ ...start, to: 'unknown' }] }))
    expect(run().stderr).toContain('invalid version 1 statechart')
    expect(fs.readdirSync(home).sort()).toEqual(['model.json', 'trace.json'])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 55_000)

it('checks the owner’s saved attempt without requiring a newer workflow schema', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-statechart-owner-'))
  try {
    const store = new Store(home)
    const ticketId = 'owner-ticket'
    try {
      store.putDoc('ticket', ticketId, { id: ticketId, mandate: { actor: { source: 'cli', id: 'you' } } })
      store.putDoc('ticket', 'foreign-ticket', { id: 'foreign-ticket', mandate: { actor: { source: 'cli', id: 'other' } } })
      const run = store.workflows.create({
        ownerId: 'cli:you', ticketId, source: 'cli', eventId: 'owner-event',
        workflowId: 'bug-fix', workflowVersion: 1, targetRevision: 'a'.repeat(40), input: {},
        steps: ['baseline'], now: 100, deadlineAt: 1000, maxAttempts: 2,
      })
      const claim = store.workflows.claim('cli:you', run.id, { now: 100, leaseMs: 100, executor: 'fixture' })!
      expect(store.workflows.finish(claim, 101, { status: 'succeeded',
        evidence: { note: 'private evidence' },
      })).toBe(true)
    } finally {
      store.close()
    }
    const run = (...args: string[]) => spawnSync(process.execPath, [
      '--import', 'tsx', 'src/cli/main.ts', 'workflow', ...args,
    ], { encoding: 'utf8', timeout: 20_000, env: {
      PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
    } })
    const exported = run('step-trace', ticketId, 'baseline')
    expect(exported.status, exported.stderr).toBe(0)
    expect(exported.stdout).not.toContain('private evidence')
    expect(run('step-trace', 'foreign-ticket', 'baseline').status).toBe(1)
    const traceFile = path.join(home, 'trace.json')
    const modelFile = path.join(home, 'model.json')
    fs.writeFileSync(traceFile, exported.stdout)
    fs.writeFileSync(modelFile, JSON.stringify({ version: 1, initial: 'ready',
      states: ['ready', 'running', 'succeeded'], terminal: ['succeeded'],
      transitions: [
        { from: 'ready', event: 'claim', to: 'running' },
        { from: 'running', event: 'succeed', to: 'succeeded' },
      ],
    }))
    const observed = run('statechart', modelFile, '--step', ticketId, 'baseline')
    const fromFile = run('statechart', modelFile, '--trace', traceFile)
    expect(observed.status, observed.stderr).toBe(0)
    expect(fromFile.status, fromFile.stderr).toBe(0)
    expect(JSON.parse(observed.stdout)).toEqual({ ...JSON.parse(fromFile.stdout),
      observedStep: { ticketId, stepId: 'baseline' },
    })
    expect(JSON.parse(observed.stdout)).toMatchObject({ trace: { checked: 2, state: 'succeeded' } })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 90_000)
