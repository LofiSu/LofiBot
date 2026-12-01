import os from 'node:os'
import path from 'node:path'

export interface ClientHomeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  cwd?: string
  homedir?: string
}

/** Resolve a profile lexically; never creates directories or reads profile data. */
export function resolveClientHome(options: ClientHomeOptions = {}): string {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const paths = platform === 'win32' ? path.win32 : path.posix
  const absolute = (value: string, name: string): string => {
    if (!value.trim() || value.includes('\0')) throw new Error(`${name} must be a non-empty path without NUL characters`)
    if (paths.isAbsolute(value)) return paths.normalize(value)
    const cwd = options.cwd ?? process.cwd()
    if (!paths.isAbsolute(cwd)) throw new Error('cwd must be an absolute path')
    return paths.resolve(cwd, value)
  }
  if (env.LOFIBOT_HOME !== undefined) return absolute(env.LOFIBOT_HOME, 'LOFIBOT_HOME')
  const home = options.homedir ?? os.homedir()
  if (!paths.isAbsolute(home) || home.includes('\0')) throw new Error('homedir must be an absolute path without NUL characters')
  if (platform === 'darwin') return paths.join(home, 'Library', 'Application Support', 'LofiBot', 'Agent')
  if (platform === 'win32') {
    // Missing LOCALAPPDATA uses the standard per-user Local AppData location.
    const local = env.LOCALAPPDATA
    if (local !== undefined && !paths.isAbsolute(local)) throw new Error('LOCALAPPDATA must be an absolute path')
    const base = local === undefined ? paths.join(home, 'AppData', 'Local') : absolute(local, 'LOCALAPPDATA')
    return paths.join(base, 'LofiBot', 'Agent')
  }
  // XDG requires absolute paths; relative or empty values are ignored.
  const state = env.XDG_STATE_HOME
  const base = state && paths.isAbsolute(state) ? absolute(state, 'XDG_STATE_HOME') : paths.join(home, '.local', 'state')
  return paths.join(base, 'lofibot')
}
