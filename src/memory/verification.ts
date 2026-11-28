const VERIFICATION_COMMANDS = new Set(['pnpm typecheck', 'pnpm lint', 'pnpm test'])

function verification(command: unknown, exitCode: unknown) {
  if (typeof command !== 'string' || !VERIFICATION_COMMANDS.has(command)
    || typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) return undefined
  return { command, exitCode }
}

/** Record a known command and its observed exit code without copying tool output or arbitrary arguments. */
export function memoryVerification(tool: string, command: unknown, result: unknown) {
  if (tool !== 'bash' || typeof result !== 'object' || result === null || !('code' in result)) return undefined
  const verified = verification(command, result.code)
  return verified ? { role: 'verification', kind: 'memory.verification', ...verified } : undefined
}

export function verificationText(message: Record<string, unknown> | null): string | undefined {
  if (message?.kind !== 'memory.verification' || message.role !== 'verification') return undefined
  const verified = verification(message.command, message.exitCode)
  return verified ? `${verified.command} exited with code ${verified.exitCode}` : undefined
}
