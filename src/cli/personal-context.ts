import { createHash } from 'node:crypto'
import { googleCredentialBinding, loadConnectorConfig, resolveGoogleCredentials } from '../connectors/config.ts'
import { ConnectorIndex } from '../connectors/index-store.ts'
import { PersonalContext } from '../memory/personal-context.ts'
import { UserError } from '../shared/errors.ts'
import { Store } from '../store/sqlite.ts'

export function runPersonalContextCommand(
  home: string,
  ownerId: string,
  redact: (text: string) => string,
  args: string[],
): unknown {
  const [command, ...parameters] = args
  const store = new Store(home, { readOnly: command === 'search' || command === 'show' })
  try {
    const config = command === 'revoke-source' ? undefined : loadConnectorConfig(home)
    const credentials = config?.enabled ? resolveGoogleCredentials(config, home) : undefined
    const allowedSources = new Set(credentials ? config?.google.services.map(service => `google:${service}`) : [])
    const binding = credentials && googleCredentialBinding(credentials)
    const context = new PersonalContext(store, redact,
      (sourceOwnerId, sourceId, sourceBinding) => sourceOwnerId === ownerId
        && allowedSources.has(sourceId) && binding !== undefined && sourceBinding === binding)
    const scope = { ownerId, principalId: ownerId }
    if (command === 'import' && parameters.length >= 1 && parameters.length <= 2) {
      const [recordId, project] = parameters as [string, string?]
      const index = new ConnectorIndex(store)
      const record = binding ? index.getBound(recordId, binding) : undefined
      if (!record || !binding) {
        const indexed = index.get(recordId)
        if (!indexed) throw new UserError('connector record is unavailable')
        if (!allowedSources.has(`google:${indexed.service}`)) {
          throw new UserError('connector source is not authorized')
        }
        throw new UserError('connector record requires a sync with the current credentials')
      }
      if (!allowedSources.has(`google:${record.service}`)) throw new UserError('connector source is not authorized')
      const text = [record.title, record.text].filter(Boolean).join('\n')
      // The existing connector index already normalizes and redacts records.
      // Include the selected project in the projection version. Explicitly
      // reimporting into a different project therefore creates a new revision.
      const version = createHash('sha256')
        .update(JSON.stringify([record.updatedAt, record.kind, record.url, text, project]))
        .digest('hex')
      const ref = context.index(ownerId, {
        sourceId: `google:${record.service}`,
        sourceBinding: binding,
        externalKey: record.externalId,
        sourceVersion: version,
        observedAt: record.updatedAt,
        kind: record.kind,
        ...(record.url ? { originUri: record.url } : {}),
        ...(project ? { projectRefs: [project] } : {}),
        text,
      })
      if (!ref) throw new UserError('context source has been revoked')
      return ref
    }
    if (command === 'search') {
      return context.search(scope, parameters.join(' ')).map(ref => context.read(scope, ref))
    }
    if (command === 'show' && parameters.length >= 1 && parameters.length <= 2) {
      const [itemId, rawRevision] = parameters as [string, string?]
      if (rawRevision === undefined) return context.readCurrent(scope, itemId)
      const revision = Number(rawRevision)
      if (!Number.isSafeInteger(revision) || revision < 1) throw new UserError('context revision must be a positive integer')
      return context.read(scope, { itemId, revision })
    }
    if (command === 'revoke-source' && parameters.length === 1) {
      const sourceId = parameters[0]!
      context.revokeSource(ownerId, sourceId)
      return { sourceId, revoked: true }
    }
    throw new UserError('usage: lofibot context import <connector-id> [project] | search [query] | show <item-id> [revision] | revoke-source <source-id>')
  } finally {
    store.close()
  }
}
