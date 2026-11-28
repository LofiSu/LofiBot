import type { ApprovalDecision } from '../core/collab.ts'

const decisions = { approve: 'approved', deny: 'denied', dismiss: 'dismissed' } as const

export interface FeishuApprovalCommand {
  decision: ApprovalDecision
  ticketId: string
  approvalId: string
  actionId: string
  token: string
}

/** Undefined identifies ordinary text. Null identifies a malformed reserved command. */
export function parseFeishuApprovalCommand(text: string): FeishuApprovalCommand | null | undefined {
  const input = text.trim()
  if (!/^\/lofibot[ \t]+approval\b/i.test(input)) return undefined
  const match = /^\/lofibot[ \t]+approval[ \t]+(approve|deny|dismiss)[ \t]+([a-zA-Z0-9_-]{1,128})[ \t]+([a-zA-Z0-9_-]{1,128})[ \t]+(act_[a-f0-9]{16})[ \t]+([a-zA-Z0-9_-]{32})$/.exec(input)
  if (!match) return null
  const [, decision, ticketId, approvalId, actionId, token] = match
  return { decision: decisions[decision as keyof typeof decisions], ticketId, approvalId, actionId, token }
}
