import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { BennyReports } from '../src/core/workflow-benny-report.ts'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

it('refuses automatic triage before opening local state unless model sharing is authorized', () => {
  const home = tempHome()
  try {
    const processResult = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'serve'], {
      encoding: 'utf8', timeout: 10_000, env: {
        PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
        LOFIBOT_BENNY_AUTO_TRIAGE: '1',
        LOFIBOT_BENNY_SLACK_PORT: '12345', LOFIBOT_BENNY_SLACK_SIGNING_SECRET: 'fixture',
        LOFIBOT_BENNY_SLACK_APP_ID: 'AAPP', LOFIBOT_BENNY_SLACK_WORKSPACE: 'TTEAM',
        LOFIBOT_BENNY_SLACK_CHANNELS: 'CPRODUCT', LOFIBOT_BENNY_PROJECT: 'product',
      },
    })
    expect(processResult.status).toBe(1)
    expect(processResult.stderr).toContain('explicitly authorized model base')
    expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('keeps model HTTP response bodies out of standalone triage diagnostics', () => {
  const home = tempHome()
  try {
    const store = new Store(home)
    const scope = { owner: 'cli:you', project: 'product', origin: {
      workspace: 'TTEAM', channel: 'CPRODUCT', thread: '123.000001', message: '123.000001',
    } }
    const { id } = new BennyReports(store, () => true).receive(scope, 'Wrong list count')!
    store.close()
    const shim = path.join(home, 'provider.mjs')
    fs.writeFileSync(shim, "globalThis.fetch = async () => new Response('private upstream response', { status: 502 })")
    const base = 'https://model.invalid/v1'
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', shim, 'src/cli/main.ts', 'benny', 'triage', id], {
      encoding: 'utf8', timeout: 10_000, env: {
        PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
        LOFIBOT_BENNY_SLACK_PORT: '12345', LOFIBOT_BENNY_SLACK_SIGNING_SECRET: 'fixture',
        LOFIBOT_BENNY_SLACK_APP_ID: 'AAPP', LOFIBOT_BENNY_SLACK_WORKSPACE: 'TTEAM',
        LOFIBOT_BENNY_SLACK_CHANNELS: 'CPRODUCT', LOFIBOT_BENNY_PROJECT: 'product',
        LOFIBOT_API_BASE: base, LOFIBOT_API_KEY: 'fixture-key', LOFIBOT_API_MODEL: 'fixture', LOFIBOT_BENNY_MODEL_BASE: base,
      },
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Benny classification is unavailable')
    expect(result.stdout + result.stderr).not.toContain('private upstream response')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 15_000)

it('classifies a scoped report manually and can read it later without a model', () => {
  const home = tempHome()
  try {
    const store = new Store(home)
    const scope = { owner: 'cli:you', project: 'product', origin: {
      workspace: 'TTEAM', channel: 'CPRODUCT', thread: '123.000001', message: '123.000001',
    } }
    const { id } = new BennyReports(store, () => true).receive(scope, 'Wrong count; send to person@example.test')!
    store.close()
    const shim = path.join(home, 'provider.mjs')
    fs.writeFileSync(shim, `
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        if (url !== 'https://model.invalid/v1/chat/completions' || init.redirect !== 'error'
          || body.tools.length || init.body.includes('person@example.test')) throw new Error('invalid request')
        return Response.json({ choices: [{ message: {
          content: JSON.stringify({kind: 'defect', summary: 'Wrong count from person@example.test'}),
        } }] })
      }
    `)
    const env = {
      PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
      LOFIBOT_BENNY_SLACK_PORT: '12345', LOFIBOT_BENNY_SLACK_SIGNING_SECRET: 'fixture',
      LOFIBOT_BENNY_SLACK_APP_ID: 'AAPP', LOFIBOT_BENNY_SLACK_WORKSPACE: 'TTEAM',
      LOFIBOT_BENNY_SLACK_CHANNELS: 'CPRODUCT', LOFIBOT_BENNY_PROJECT: 'product',
    }
    const invoke = (overrides: NodeJS.ProcessEnv) => spawnSync(
      process.execPath, ['--import', 'tsx', '--import', shim, 'src/cli/main.ts', 'benny', 'triage', id],
      { encoding: 'utf8', timeout: 10_000, env: { ...env, ...overrides } },
    )
    const base = 'https://model.invalid/v1'
    const classified = invoke({
      LOFIBOT_API_BASE: base, LOFIBOT_API_KEY: 'fixture-key', LOFIBOT_API_MODEL: 'fixture', LOFIBOT_BENNY_MODEL_BASE: base,
    })
    expect(classified.status, classified.stderr).toBe(0)
    const result = { reportId: id, classification: { kind: 'defect', summary: 'Wrong count from [redacted]' } }
    expect(JSON.parse(classified.stdout)).toEqual(result)
    const saved = invoke({})
    expect(saved.status, saved.stderr).toBe(0)
    expect(JSON.parse(saved.stdout)).toEqual(result)
    const wrongScope = invoke({ LOFIBOT_BENNY_PROJECT: 'another-project' })
    expect(wrongScope.status).toBe(1)
    expect(wrongScope.stderr).toContain('outside the configured scope')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 30_000)
