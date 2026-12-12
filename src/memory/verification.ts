const VERIFICATION_COMMANDS = new Set(['pnpm typecheck', 'pnpm lint', 'pnpm test'])

function verification(command: unknown, exitCode: unknown) {
  if (typeof command !== 'string' || !VERIFICATION_COMMANDS.has(command)
    || typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) return undefined
  return { command, exitCode }
}

export interface VerificationRecord {
  role: 'verification'
  kind: 'memory.verification'
  command: string
  exitCode: number
}

/** Record a known command and the execution status without including output or arbitrary arguments. */
export function memoryVerification(command: unknown, exitCode: unknown): VerificationRecord | undefined {
  const verified = verification(command, exitCode)
  return verified ? { role: 'verification', kind: 'memory.verification', ...verified } : undefined
}

export function verificationText(message: Record<string, unknown> | null): string | undefined {
  if (message?.kind !== 'memory.verification' || message.role !== 'verification') return undefined
  const verified = verification(message.command, message.exitCode)
  return verified ? `${verified.command} returned status code ${verified.exitCode}` : undefined
}
