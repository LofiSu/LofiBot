import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import type { Vault } from '../env/vault.ts'

export interface HarnessDescriptor { id: string; label: string; command: string; available: boolean; source: 'path' | 'configured' | 'builtin' }
export interface ProviderKey { provider: string; model?: string; masked: string; configuredAt: string }

const candidates = [
  ['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['opencode', 'OpenCode'],
  ['hermes', 'Hermes Agent'], ['deepseek', 'DeepSeek'], ['pi', 'Pi'],
] as const

async function onPath(command: string): Promise<boolean> {
  const paths = (process.env.PATH ?? '').split(':').filter(Boolean)
  for (const dir of paths) { try { await access(`${dir}/${command}`, constants.X_OK); return true } catch {} }
  return false
}

export async function discoverHarnesses(configured: string[] = []): Promise<HarnessDescriptor[]> {
  const configuredSet = new Set(configured)
  return Promise.all(candidates.map(async ([id, label]) => ({ id, label, command: id, available: configuredSet.has(id) || await onPath(id), source: configuredSet.has(id) ? 'configured' : 'path' as const })))
}

export async function githubAuthStatus(): Promise<{ authenticated: boolean; login?: string; scopes?: string[]; error?: string }> {
  return new Promise(resolve => {
    const child = spawn('gh', ['auth', 'status', '--hostname', 'github.com'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    const timer = setTimeout(() => { child.kill(); resolve({ authenticated: false, error: 'GitHub CLI status timed out.' }) }, 5000)
    child.on('error', () => { clearTimeout(timer); resolve({ authenticated: false, error: 'GitHub CLI is unavailable.' }) })
    child.on('close', code => { clearTimeout(timer); const login = /account\s+([A-Za-z0-9][A-Za-z0-9-]*)/i.exec(output)?.[1] ?? /Logged in to .* as ([A-Za-z0-9-]+)/i.exec(output)?.[1]; resolve({ authenticated: code === 0, ...(login ? { login } : {}), ...(code === 0 ? {} : { error: 'GitHub is not authenticated.' }) }) })
  })
}

export async function startGithubLogin(): Promise<{ started: boolean; message: string }> {
  return new Promise(resolve => {
    const child = spawn('gh', ['auth', 'login', '--hostname', 'github.com', '--web'], { stdio: 'ignore', detached: true })
    child.once('error', () => resolve({ started: false, message: 'GitHub CLI is unavailable.' }))
    child.once('spawn', () => { child.unref(); resolve({ started: true, message: 'GitHub login opened in the browser.' }) })
  })
}

export class ProviderKeyStore {
  private readonly keys = new Map<string, { value: string; model?: string; configuredAt: string }>()
  constructor(private readonly vault?: Vault) {
    for (const name of vault?.names() ?? []) {
      if (!name.startsWith('provider-api-key:')) continue
      const provider = name.slice('provider-api-key:'.length)
      const value = this.vault?.resolveForChild([name])?.[name]
      if (value) this.keys.set(provider, { value, configuredAt: new Date().toISOString() })
    }
  }
  set(provider: string, value: string, model?: string): ProviderKey {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || typeof value !== 'string' || value.trim().length < 8 || value.length > 4096) throw new RangeError('Invalid provider API key.')
    const entry = { value: value.trim(), model: model?.trim() || undefined, configuredAt: new Date().toISOString() }; this.keys.set(provider, entry)
    this.vault?.set('provider-api-key:' + provider, entry.value)
    return this.view(provider, entry)
  }
  list(): ProviderKey[] { return [...this.keys].map(([provider, entry]) => this.view(provider, entry)) }
  delete(provider: string): boolean {
    const deleted = this.keys.delete(provider)
    if (deleted) this.vault?.set('provider-api-key:' + provider, '')
    return deleted
  }
  get(provider: string): string | undefined { return this.keys.get(provider)?.value }
  private view(provider: string, entry: { value: string; model?: string; configuredAt: string }): ProviderKey { return { provider, ...(entry.model ? { model: entry.model } : {}), masked: entry.value.slice(0, 3) + '…' + entry.value.slice(-4), configuredAt: entry.configuredAt } }
}
