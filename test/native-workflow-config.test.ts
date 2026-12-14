import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLocalBugFixProfile, loadNativeBugFixConfig, selectsLocalBugFix } from '../src/env/native-workflow-config.ts'

const baseline = 'a'.repeat(40)

describe('owner-configured native bug-fix workflow', () => {
  let home: string
  let file: string
  const project = {
    id: 'lofi', source: '/private/tmp/project', baseline,
    verification: { argv: ['/usr/bin/true'], environmentRevision: 'project-tests-v1', expectedFailure: 1 },
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-workflow-config-'))
    file = path.join(home, 'native-bug-fix.json')
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  it('is opt-in and loads a pinned baseline, verifier and bounded defaults', () => {
    expect(loadNativeBugFixConfig(home)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify(project))
    expect(loadNativeBugFixConfig(home)).toMatchObject({
      ...project, timeoutMs: 600_000, leaseMs: 180_000, maxAttempts: 3,
    })
  })

  it('binds the owner Inbox admission to the verification environment', () => {
    const configured = { ...project, source: home }
    fs.writeFileSync(file, JSON.stringify(configured))
    const first = createLocalBugFixProfile(home)!
    expect(first.requireInboxBinding).toBe(true)
    expect(first.projectId).toBe('lofi')
    expect(first.admissionFingerprint).toMatch(/^[0-9a-f]{64}$/)

    fs.writeFileSync(file, JSON.stringify({
      ...configured, verification: { ...configured.verification, environmentRevision: 'tests-v2' },
    }))
    expect(createLocalBugFixProfile(home)?.admissionFingerprint).not.toBe(first.admissionFingerprint)
  })

  it('rejects mutable selectors, untrusted write access and unknown config keys', () => {
    fs.writeFileSync(file, JSON.stringify({ ...project, baseline: 'HEAD' }))
    expect(() => loadNativeBugFixConfig(home)).toThrow('baseline')
    fs.writeFileSync(file, JSON.stringify({ ...project, shell: 'not an option' }))
    expect(() => loadNativeBugFixConfig(home)).toThrow('unknown')
    fs.writeFileSync(file, JSON.stringify(project))
    fs.chmodSync(file, 0o666)
    expect(() => loadNativeBugFixConfig(home)).toThrow('owner-controlled')
  })

  it('only selects a properly addressed local CLI request for the configured project', () => {
    const actor = { source: 'cli', id: 'you' }
    const trigger = { source: 'cli', actor, human: true, text: 'workflow bug-fix lofi Fix scrolling' }
    expect(selectsLocalBugFix('lofi', trigger)).toBe(true)
    expect(selectsLocalBugFix('lofi', { ...trigger, text: 'please fix scrolling' })).toBe(false)
    expect(selectsLocalBugFix('lofi', { ...trigger, text: 'workflow bug-fix lofi' })).toBe(false)
    expect(selectsLocalBugFix('other', trigger)).toBe(false)
    expect(selectsLocalBugFix('lofi', { ...trigger, source: 'im' })).toBe(false)
    expect(selectsLocalBugFix('lofi', { ...trigger, actor: { ...actor, id: 'other' } })).toBe(false)
    expect(selectsLocalBugFix('lofi', { ...trigger, human: false })).toBe(false)
  })
})
