export interface MemoryClaim {
  key: string
  text: string
  evidenceIds: number[]
  supersededIds: number[]
}

export interface ConsolidatedClaims {
  legacy?: string
  claims: MemoryClaim[]
}

const MAX_CHANGE_COUNT = 12
const MAX_CLAIM_TEXT = 320
const MAX_HISTORICAL_IDS = 16

export function evidenceId(value: unknown): number | undefined {
  const id = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function reviseClaims(
  current: ConsolidatedClaims,
  proposed: unknown,
  availableIds: ReadonlySet<number>,
  redact: (text: string) => string,
  allowLegacyCorrections: boolean,
): ConsolidatedClaims | undefined {
  if (!Array.isArray(proposed) || proposed.length > MAX_CHANGE_COUNT) throw new Error('Invalid claim changes')
  const claims = new Map(current.claims.map(claim => [claim.key, claim]))
  const seen = new Set<string>()
  let changed = false
  let legacy = current.legacy
  for (const value of proposed) {
    const item = value as { key?: unknown; text?: unknown; evidence_ids?: unknown; remove_legacy_line?: unknown } | null
    if (typeof item?.key !== 'string' || !/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/.test(item.key)
      || item.key.length > 80 || redact(item.key) !== item.key || seen.has(item.key)
      || typeof item.text !== 'string' || !item.text.trim() || item.text.length > MAX_CLAIM_TEXT
      || /[\u0000-\u001f\u007f]|\bEvidence rows:/i.test(item.text)) throw new Error('Invalid claim')
    seen.add(item.key)
    const ids = Array.isArray(item.evidence_ids) ? item.evidence_ids.map(evidenceId) : []
    if (!ids.length || ids.length > availableIds.size
      || ids.some(id => id === undefined || !availableIds.has(id))) throw new Error('Invalid claim evidence')
    const evidenceIds = [...new Set(ids as number[])].sort((a, b) => a - b)
    const previous = claims.get(item.key)
    const text = currentClaimText(redact(item.text.trim()), previous?.text)
    if (item.remove_legacy_line !== undefined && allowLegacyCorrections) {
      if (typeof item.remove_legacy_line !== 'string' || /[\u0000-\u001f\u007f]/.test(item.remove_legacy_line)
        || !item.remove_legacy_line.trim() || /^Evidence rows:/.test(item.remove_legacy_line)
        || redact(item.remove_legacy_line) !== item.remove_legacy_line) throw new Error('Invalid legacy claim correction')
      const lines = legacy?.split('\n') ?? []
      const matching = lines.filter(line => line === item.remove_legacy_line)
      if (matching.length !== 1) throw new Error('Legacy correction must match exactly one line')
      legacy = lines.filter(line => line !== item.remove_legacy_line).join('\n').trim()
      changed = true
    }
    if (previous && text === previous.text) {
      const support = historicalIds([...previous.evidenceIds, ...evidenceIds], [])
      claims.set(item.key, {
        ...previous, evidenceIds: support,
        supersededIds: historicalIds(previous.supersededIds, support),
      })
      changed = true
      continue
    }
    if (previous && Math.max(...evidenceIds) <= Math.max(...previous.evidenceIds)) {
      claims.set(item.key, {
        ...previous,
        supersededIds: historicalIds([...previous.supersededIds, ...evidenceIds], previous.evidenceIds),
      })
      changed = true
      continue
    }
    claims.set(item.key, {
      key: item.key, text, evidenceIds,
      supersededIds: historicalIds([...(previous?.supersededIds ?? []), ...(previous?.evidenceIds ?? [])], evidenceIds),
    })
    changed = true
  }
  return changed ? { legacy, claims: [...claims.values()] } : undefined
}

/** Keep explicit historical asides out of the current value, while retaining their evidence IDs. */
function currentClaimText(text: string, previous: string | undefined): string {
  const retirement = /(?:[,.;]\s+)(?:and\s+)?(?:(?:treat|mark|consider)\s+([a-z0-9]+(?:-[a-z0-9]+)+)\s+as\s+(?:retired|obsolete|superseded|deprecated|historical)|(?:do not|never)\s+use\s+([a-z0-9]+(?:-[a-z0-9]+)+))[.!]?$/i.exec(text)
  const identifier = retirement?.[1] ?? retirement?.[2]
  const tokens = (value: string): string[] => value.match(/\b[A-Z0-9]+(?:-[A-Z0-9]+)+\b/g) ?? []
  if (!retirement || !identifier || !tokens(previous ?? '').includes(identifier)) return text
  const active = text.slice(0, retirement.index).trimEnd()
  const family = identifier.slice(0, identifier.lastIndexOf('-') + 1)
  const activeTokens = tokens(active)
  // A standalone prohibition remains a useful rule. Remove an aside only when the replacement is explicit.
  return !activeTokens.includes(identifier)
    && activeTokens.some(value => value.startsWith(family) && !value.slice(family.length).includes('-'))
    ? active + '.' : text
}

function historicalIds(ids: number[], currentIds: number[]): number[] {
  return [...new Set(ids)].filter(id => !currentIds.includes(id))
    .sort((a, b) => b - a).slice(0, MAX_HISTORICAL_IDS)
}

export function renderClaims(document: ConsolidatedClaims): string {
  const lines = document.claims.map(claim => {
    const latest = 'Evidence rows: ' + claim.evidenceIds.join(', ')
    const historical = claim.supersededIds.length ? '; Earlier evidence rows: ' + claim.supersededIds.join(', ') : ''
    return `- **${claim.key}**: ${claim.text} (${latest}${historical})`
  })
  return [document.legacy, ['# Durable claims', ...lines].join('\n')].filter(Boolean).join('\n\n') + '\n'
}
