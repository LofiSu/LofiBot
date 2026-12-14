import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { claimClientProfile, discoverClientProfile, clientDiscoveryPath } from '../src/client/discovery.ts'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
const home = () => { const value = mkdtempSync(join(tmpdir(), 'client-lease-')); homes.push(value); return value }
const connection = { version: 1 as const, address: 'http://127.0.0.1:12345', token: 'a'.repeat(64) }

test('two hosts discover the same process-owned profile without a second owner', async () => {
  const profile = home()
  const owner = await claimClientProfile(profile, async () => connection)
  try {
    expect(await discoverClientProfile(profile)).toEqual(connection)
    expect(await discoverClientProfile(profile)).toEqual(connection)
    await expect(claimClientProfile(profile, async () => connection)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(await discoverClientProfile(profile)).toEqual(connection)
  } finally { await owner.close() }
  expect(existsSync(clientDiscoveryPath(profile))).toBe(false)
  const next = await claimClientProfile(profile, async () => connection)
  await next.close()
})

test('waits for owner readiness without admitting another owner', async () => {
  const profile = home()
  let ready!: () => void
  const wait = new Promise<void>(resolve => { ready = resolve })
  const owner = await claimClientProfile(profile, async () => { await wait; return connection })
  try {
    const pending = discoverClientProfile(profile)
    await expect(claimClientProfile(profile, async () => connection)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    ready()
    expect(await pending).toEqual(connection)
  } finally { ready(); await owner.close() }
})

test('never removes arbitrary files masquerading as profile discovery sockets', async () => {
  const profile = home()
  writeFileSync(clientDiscoveryPath(profile), 'keep')
  await expect(claimClientProfile(profile, async () => connection)).rejects.toThrow()
  const fs = await import('node:fs')
  expect(fs.readFileSync(clientDiscoveryPath(profile), 'utf8')).toBe('keep')
})

test('rejects invalid remote discovery and bounds stalled handshake/shutdown', async () => {
  const profile = home()
  const owner = await claimClientProfile(profile, async () => ({ ...connection, address: 'https://evil.example' }))
  try { await expect(discoverClientProfile(profile)).rejects.toThrow(/discovery/i) } finally { await owner.close() }
  const stalled = await claimClientProfile(profile, () => new Promise(() => {}))
  try { await expect(discoverClientProfile(profile, { timeoutMs: 30 })).rejects.toThrow(/timed out/i) } finally { await stalled.close() }
})
