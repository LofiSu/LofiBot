import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { loadClientAssets } from '../src/client/assets.ts'

test('serves the manifest-bound shared browser bundle, never adjacent backend or profile files', () => {
  const home = mkdtempSync(join(tmpdir(), 'client-assets-'))
  try {
    const body = 'export const shared = true'
    writeFileSync(join(home, 'browser.js'), body)
    writeFileSync(join(home, 'vault.json'), '{"secret":"never serve"}')
    const entry = { name: 'browser.js', sha256: createHash('sha256').update(body).digest('hex') }
    writeFileSync(join(home, 'client-assets.json'), JSON.stringify({ version: 1, files: [entry] }))
    const assets = loadClientAssets(home)
    expect(assets.get('/')?.body.toString()).toContain('/assets/browser.js')
    expect(assets.get('/assets/browser.js')?.body.toString()).toBe(body)
    expect(assets.has('/assets/vault.json')).toBe(false)
    writeFileSync(join(home, 'browser.js'), 'tampered')
    expect(() => loadClientAssets(home)).toThrow(/integrity/i)
    writeFileSync(join(home, 'client-assets.json'), JSON.stringify({ version: 1, files: [{ ...entry, name: '../vault.json' }] }))
    expect(() => loadClientAssets(home)).toThrow(/manifest/i)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('rejects symlinked bundle files rather than reading arbitrary profile paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'client-assets-'))
  try {
    writeFileSync(join(home, 'private'), 'secret')
    symlinkSync(join(home, 'private'), join(home, 'browser.js'))
    writeFileSync(join(home, 'client-assets.json'), JSON.stringify({ version: 1, files: [{ name: 'browser.js', sha256: 'a'.repeat(64) }] }))
    expect(() => loadClientAssets(home)).toThrow()
  } finally { rmSync(home, { recursive: true, force: true }) }
})
