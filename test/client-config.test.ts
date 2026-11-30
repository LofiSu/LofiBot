import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveClientHome } from '../src/env/client-config.ts'
import { defaultHome } from '../src/cli/demo.ts'

afterEach(() => vi.unstubAllEnvs())

describe('client profile home', () => {
  it.each([
    ['darwin', {}, '/users/me/Library/Application Support/LofiBot/Agent'],
    ['linux', {}, '/users/me/.local/state/lofibot'],
    ['linux', { XDG_STATE_HOME: '/state' }, '/state/lofibot'],
    ['win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'C:\\Users\\me\\AppData\\Local\\LofiBot\\Agent'],
    ['win32', {}, 'C:\\Users\\me\\AppData\\Local\\LofiBot\\Agent'],
  ] as const)('uses the stable %s profile', (platform, env, expected) => {
    const homedir = platform === 'win32' ? 'C:\\Users\\me' : '/users/me'
    expect(resolveClientHome({ platform, env, homedir, cwd: '/elsewhere' })).toBe(expected)
  })

  it('resolves explicit relative overrides against the supplied cwd', () => {
    expect(resolveClientHome({ platform: 'linux', env: { LOFIBOT_HOME: './profiles/../mine' }, cwd: '/work', homedir: '/users/me' })).toBe('/work/mine')
  })

  it('normalizes absolute overrides without consulting the working directory', () => {
    expect(resolveClientHome({ platform: 'linux', env: { LOFIBOT_HOME: '/profiles/a/../b' }, cwd: '/other', homedir: '/users/me' })).toBe('/profiles/b')
  })

  it.each(['', '  ', '\u0000bad'])('rejects invalid explicit homes %j', value => {
    expect(() => resolveClientHome({ env: { LOFIBOT_HOME: value } })).toThrow(/LOFIBOT_HOME/)
  })

  it('ignores relative XDG_STATE_HOME according to the XDG specification', () => {
    expect(resolveClientHome({ platform: 'linux', env: { XDG_STATE_HOME: 'relative' }, homedir: '/users/me', cwd: '/work' })).toBe('/users/me/.local/state/lofibot')
  })

  it('rejects relative Windows Local AppData instead of deriving a default from cwd', () => {
    expect(() => resolveClientHome({ platform: 'win32', env: { LOCALAPPDATA: 'relative' }, homedir: 'C:\\Users\\me', cwd: 'C:\\work' })).toThrow(/LOCALAPPDATA/)
  })

  it('makes the existing CLI default use the shared resolver', () => {
    vi.stubEnv('LOFIBOT_HOME', '')
    expect(() => defaultHome()).toThrow(/LOFIBOT_HOME/)
  })
})

describe('legacy profile transition', () => {
  it('refuses to abandon a checkout profile unless its home is explicitly selected', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-legacy-profile-'))
    try {
      fs.mkdirSync(path.join(root, '.lofibot'))
      fs.writeFileSync(path.join(root, '.lofibot', 'gateway.config.json'), '{}')
      vi.spyOn(process, 'cwd').mockReturnValue(root)
      vi.stubEnv('LOFIBOT_HOME', undefined)
      expect(() => defaultHome()).toThrow(/legacy.*LOFIBOT_HOME/i)
      vi.stubEnv('LOFIBOT_HOME', path.join(root, '.lofibot'))
      expect(defaultHome()).toBe(path.join(root, '.lofibot'))
      expect(fs.readdirSync(root)).toEqual(['.lofibot'])
    } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }) }
  })
})
