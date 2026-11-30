import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { chmodSync, readdirSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { Store } from '../store/sqlite.ts'
import { backupStore } from '../store/backup.ts'
import { importLegacyBots } from '../client/migrate.ts'
import { importLegacyDesktop } from '../client/migrate-native.ts'
import { clientDiscoveryPath } from '../client/discovery.ts'

export interface ClientMigrationSummary {
  version: 1
  kind: 'bots' | 'desktop'
  mode: 'dry-run' | 'apply'
  sourceId: string
  snapshotSha256: string
  counts: Record<string, number>
  pendingSettingCount: number
  ignoredEntryCount: number
  backups?: { path: string; sha256: string }[]
  manifest?: string
}
export function clientMigrateUsage(): string {
  return 'client-migrate <bots|desktop> --source <path> --source-id <stable-id> [--dry-run | --apply --backup-dir <private-directory>]\nOnly legacy Bot tables or desktop metadata are imported; native profile databases are not migrated. No work is resumed.'
}
function parse(args: readonly string[]) {
  const kind = args[0]
  if (kind !== 'bots' && kind !== 'desktop') throw new Error(clientMigrateUsage())
  const values = new Map<string, string>()
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!
    if (!['--source', '--source-id', '--backup-dir', '--dry-run', '--apply'].includes(flag) || values.has(flag)) throw new Error(clientMigrateUsage())
    if (flag === '--dry-run' || flag === '--apply') values.set(flag, 'true')
    else {
      const value = args[++i]
      if (!value || value.startsWith('--') || value.includes('\0')) throw new Error(clientMigrateUsage())
      values.set(flag, value)
    }
  }
  const source = values.get('--source'), sourceId = values.get('--source-id'), backup = values.get('--backup-dir')
  const apply = values.has('--apply')
  if (!source || !sourceId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sourceId) || (apply && values.has('--dry-run')) || (apply && !backup) || (!apply && backup)) throw new Error(clientMigrateUsage())
  return { kind: kind as 'bots' | 'desktop', source: resolve(source), sourceId, backup, apply }
}
function present(file: string): boolean {
  try { lstatSync(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
function plannedReal(file: string): string {
  const suffix: string[] = []
  let ancestor = resolve(file)
  while (!present(ancestor)) { suffix.unshift(basename(ancestor)); ancestor = dirname(ancestor) }
  return join(realpathSync(ancestor), ...suffix)
}
function removeTemporary(directory: string): void {
  chmodSync(directory, 0o700)
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) removeTemporary(join(directory, entry.name))
  }
  rmSync(directory, { recursive: true, force: true })
}
/** Hold the same kernel socket lease as the resident, without discovery secrets,
 * stale-socket cleanup, Runtime construction, model loading or recovery. */
async function lease(home: string): Promise<() => Promise<void>> {
  if (present(join(home, '.client.sock'))) throw new Error('Stop the resident backend and remove its stale discovery socket before migration; migration does not stop it automatically.')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const socketPath = clientDiscoveryPath(home)
  const server = createServer(socket => socket.destroy())
  try {
    await new Promise<void>((accept, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => { server.removeListener('error', reject); accept() })
    })
  } catch { throw new Error('Stop the resident backend before migration; the profile lease is unavailable.') }
  return () => new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()))
}

/** Explicit metadata migration. Default dry-run executes the real importer only
 * against a disposable consistent destination snapshot. Output is allowlisted;
 * messages, drafts, pending settings values and credentials never reach stdout. */
export async function runClientMigrateCommand(
  home: string,
  args: readonly string[],
  emit: (summary: ClientMigrationSummary) => void = summary => console.log(JSON.stringify(summary)),
): Promise<ClientMigrationSummary> {
  const options = parse(args)
  const destination = resolve(home)
  const temporary = mkdtempSync(join(tmpdir(), 'lofibot-client-migrate-'))
  let release: (() => Promise<void>) | undefined
  let store: Store | undefined
  try {
    let target = join(temporary, 'destination')
    let backups = join(temporary, 'backups')
    let preflight: { path: string; sha256: string } | undefined
    if (options.apply) {
      const planned = plannedReal(options.backup!)
      const source = realpathSync(options.source)
      const targetHome = plannedReal(destination)
      const sourceDirectory = options.kind === 'bots' ? dirname(source) : source
      if (planned === sourceDirectory || (options.kind === 'desktop' && planned.startsWith(sourceDirectory + sep)) || planned === source || planned.startsWith(source + sep) || planned === targetHome || planned.startsWith(targetHome + sep)) throw new Error('Unsafe backup directory.')
      release = await lease(destination)
      mkdirSync(planned, { recursive: true, mode: 0o700 })
      chmodSync(planned, 0o700)
      backups = planned
      target = destination
      if (existsSync(join(destination, 'lofibot.db'))) {
        const path = join(backups, randomUUID() + '-pre-open.db')
        preflight = { path, sha256: backupStore(destination, path).sha256 }
      }
    } else if (existsSync(join(destination, 'lofibot.db'))) {
      mkdirSync(target, { recursive: true, mode: 0o700 })
      backupStore(destination, join(target, 'lofibot.db'))
    }
    store = new Store(target)
    const common = { sourceId: options.sourceId, backupDirectory: backups }
    const report = options.kind === 'bots'
      ? importLegacyBots(store, { ...common, sourcePath: options.source })
      : importLegacyDesktop(store, { ...common, sourceHome: options.source })
    const counts: Record<string, number> = {}
    for (const mapping of report.mapping) counts[mapping.kind] = (counts[mapping.kind] ?? 0) + 1
    const summary: ClientMigrationSummary = {
      version: 1, kind: options.kind, mode: options.apply ? 'apply' : 'dry-run', sourceId: options.sourceId,
      snapshotSha256: report.snapshotSha256, counts,
      pendingSettingCount: 'pendingSettings' in report ? report.pendingSettings.length : 0,
      ignoredEntryCount: 'ignoredSourceEntries' in report ? report.ignoredSourceEntries.length : 0,
    }
    if (options.apply) {
      summary.backups = [...(preflight ? [preflight] : []), ...('backups' in report ? [report.backups.source, report.backups.destination] : [report.destinationBackup])]
      summary.manifest = 'backups' in report ? report.backups.manifest : report.manifest
    }
    emit(summary)
    return summary
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Stop the resident backend')) throw error
    throw new Error('Client migration failed; source validation, snapshot identity, or destination checks did not pass.')
  } finally {
    try { store?.close() } finally {
      try { await release?.() } finally { removeTemporary(temporary) }
    }
  }
}
