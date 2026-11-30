import { MIN_SECRET_LENGTH, redactKnownSecrets } from './sanitize.ts'

/**
 * These credential forms can extend across whitespace or lines. Once a
 * potential header appears, leave the rest for whole-response redaction.
 */
const DEFERRED_CREDENTIAL = /-----BEGIN|aws_secret_access_key|aws_access_key_id|aws_session_token|AccessKeyId|SecretAccessKey|SessionToken/i
const MAX_LOOKAHEAD = 8 * 1024
const CREDENTIAL_HEADER_LOOKAHEAD = 24
const PREVIEW_BREAK = /[\s。？！\p{Script=Han}]/u

/**
 * Gates untrusted visible text before it reaches a streaming preview.
 * Final replies still use the standard whole-response redaction. Incomplete
 * tokens and ambiguous multiline credentials are never emitted by this gate.
 */
export function createVisiblePreview(explicit: readonly string[], discovered: readonly string[]) {
  const secrets = [...new Set([...explicit.filter(Boolean), ...discovered.filter(secret => secret.length >= MIN_SECRET_LENGTH)])]
  const lookahead = secrets.reduce((max, secret) => Math.max(max, secret.length), CREDENTIAL_HEADER_LOOKAHEAD)
  let pending = ''
  let disabled = false

  return (chunk: string): string => {
    if (disabled) return ''
    if (pending.length + chunk.length > MAX_LOOKAHEAD) {
      disabled = true
      pending = ''
      return ''
    }
    pending += chunk
    const header = pending.search(DEFERRED_CREDENTIAL)
    const limit = Math.min(pending.length - lookahead, header < 0 ? pending.length : header)
    let boundary = Math.max(0, limit)
    while (boundary > 0 && !PREVIEW_BREAK.test(pending.charAt(boundary - 1))) boundary--
    if (!boundary) return ''

    // Retreat past every complete secret split by the boundary, including any
    // that become split as we move left to an earlier preview break.
    for (;;) {
      let safe = boundary
      for (const secret of secrets) {
        for (let at = pending.lastIndexOf(secret, boundary - 1); at >= 0 && at + secret.length > boundary;
          at = at > 0 ? pending.lastIndexOf(secret, at - 1) : -1) {
          safe = Math.min(safe, at)
        }
      }
      if (safe === boundary) break
      boundary = safe
      while (boundary > 0 && !PREVIEW_BREAK.test(pending.charAt(boundary - 1))) boundary--
    }
    if (!boundary) {
      if (header >= 0) {
        disabled = true
        pending = ''
      }
      return ''
    }
    const prefix = pending.slice(0, boundary)
    pending = pending.slice(boundary)
    return redactKnownSecrets(prefix, explicit, discovered)
  }
}
