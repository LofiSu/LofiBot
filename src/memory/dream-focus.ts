/** Owner-controlled prioritization, with the normal evidence and write checks still in effect. */
export function dreamFocusInstruction(focus: string | undefined, redact: (text: string) => string): string {
  const text = redact(focus ?? '').trim().slice(0, 1_000)
  return text ? ' Owner focus for selecting durable knowledge: ' + JSON.stringify(text)
    + '. Focus guides selection only. Keep applying all scope, evidence, and output rules.' : ''
}
