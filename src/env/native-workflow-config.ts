import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Ticket, Trigger } from '../shared/types.ts'
import { createWorkflowCandidateStore } from './workflow-candidate.ts'
import { createLocalWorkflowVerifier } from './workflow-verifier-host.ts'
import { createLocalWorkflowImplementation } from './workflow-implementation-host.ts'

const CONFIG_FILE = 'native-bug-fix.json'
const MAX_CONFIG_BYTES = 16 * 1024

export interface NativeBugFixConfig {
  id: string
  source: string
  baseline: string
  timeoutMs: number
  leaseMs: number
  maxAttempts: number
  implementation?: { argv: string[]; timeoutMs?: number }
  verification: {
    argv: string[]
    environmentRevision: string
    expectedFailure: number
    timeoutMs?: number
  }
}

export function loadNativeBugFixConfig(home: string): NativeBugFixConfig | undefined {
  let fd: number
  try {
    fd = fs.openSync(path.join(home, CONFIG_FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`cannot open ${CONFIG_FILE} as an owner-controlled regular file`)
  }
  try {
    const stat = fs.fstatSync(fd)
    const uid = process.getuid?.()
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || (uid !== undefined && stat.uid !== uid)) {
      throw new Error(`${CONFIG_FILE} must be an owner-controlled regular file`)
    }
    if (stat.size > MAX_CONFIG_BYTES) throw new Error(`${CONFIG_FILE} exceeds its size limit`)
    let value: unknown
    try {
      value = JSON.parse(fs.readFileSync(fd, 'utf8'))
    } catch {
      throw new Error(`${CONFIG_FILE} is not valid JSON`)
    }
    return parseConfig(value)
  } finally {
    fs.closeSync(fd)
  }
}

function parseConfig(value: unknown): NativeBugFixConfig {
  const config = object(value, ['id', 'source', 'baseline', 'timeoutMs', 'leaseMs', 'maxAttempts', 'verification', 'implementation'])
  const { id, source, baseline } = config
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(id)) throw new Error('invalid native bug-fix project id')
  if (typeof source !== 'string' || !path.isAbsolute(source) || source.includes('\0')) {
    throw new Error('native bug-fix source must be an absolute path')
  }
  if (typeof baseline !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline)) {
    throw new Error('native bug-fix baseline must be a full Git commit ID')
  }
  const verify = object(config.verification, ['argv', 'environmentRevision', 'expectedFailure', 'timeoutMs'])
  const { argv, environmentRevision } = verify
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string' && !arg.includes('\0'))
    || typeof argv[0] !== 'string' || !path.isAbsolute(argv[0])) {
    throw new Error('native bug-fix verification requires an absolute executable and argument array')
  }
  if (typeof environmentRevision !== 'string' || !environmentRevision.trim() || environmentRevision.length > 128) {
    throw new Error('native bug-fix verification requires an environment revision')
  }
  const implementation = config.implementation === undefined ? undefined : object(config.implementation, ['argv', 'timeoutMs'])
  const implementationArgv = implementation?.argv
  if (implementation && (!Array.isArray(implementationArgv)
    || !implementationArgv.every(arg => typeof arg === 'string' && !arg.includes(String.fromCharCode(0)))
    || typeof implementationArgv[0] !== 'string' || !path.isAbsolute(implementationArgv[0]))) {
    throw new Error('native bug-fix implementation requires an absolute executable and argument array')
  }
  const timeoutMs = boundedInt(config.timeoutMs, 'timeoutMs', 1_000, 86_400_000, 600_000)
  return {
    id, source, baseline, timeoutMs,
    leaseMs: boundedInt(config.leaseMs, 'leaseMs', 1_000, timeoutMs, Math.min(timeoutMs, 180_000)),
    maxAttempts: boundedInt(config.maxAttempts, 'maxAttempts', 1, 10, 3),
    ...(implementation && Array.isArray(implementationArgv) && { implementation: {
      argv: implementationArgv as string[],
      ...(implementation.timeoutMs === undefined ? {} : {
        timeoutMs: boundedInt(implementation.timeoutMs, 'implementation.timeoutMs', 1, 600_000),
      }),
    } }),
    verification: {
      argv,
      environmentRevision,
      expectedFailure: boundedInt(verify.expectedFailure, 'verification.expectedFailure', 1, 255),
      ...(verify.timeoutMs === undefined ? {} : {
        timeoutMs: boundedInt(verify.timeoutMs, 'verification.timeoutMs', 1, 600_000),
      }),
    },
  }
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a native bug-fix config object')
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error('unknown native bug-fix config key')
  return value as Record<string, unknown>
}

function boundedInt(value: unknown, key: string, min: number, max: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`native bug-fix ${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

/** Only call on a trigger the local entry point admitted as owner-authored. */
export function selectsLocalBugFix(project: string, trigger: Pick<Trigger, 'source' | 'actor' | 'human' | 'text'>): boolean {
  if (trigger.source !== 'cli' || trigger.actor.source !== 'cli' || trigger.actor.id !== 'you' || !trigger.human) return false
  const [workflow, mode, id, task] = trigger.text.trim().split(/\s+/, 4)
  return workflow === 'workflow' && mode === 'bug-fix' && id === project && Boolean(task)
}

export function createLocalBugFixProfile(home: string) {
  const config = loadNativeBugFixConfig(home)
  if (!config) return undefined
  const { id, source, baseline } = config
  const candidates = config.implementation && createWorkflowCandidateStore({
    repository: id, source, baseline, stateDirectory: home,
  })
  const implementation = config.implementation && candidates && createLocalWorkflowImplementation({
    source, baseline, ...config.implementation, publish: candidates.publish,
  })
  const verification = createLocalWorkflowVerifier({
    repository: id, source, ...config.verification,
    ...(candidates && { candidateTransfer: { baseline, resolve: candidates.resolve } }),
  })
  const identity = JSON.stringify(config)
  const admissionFingerprint = createHash('sha256').update(JSON.stringify([
    identity, verification.commandFingerprint, verification.environmentFingerprint, implementation?.authorizationFingerprint,
  ])).digest('hex')
  const selection = Object.freeze({
    ownerId: 'cli:you', repository: id, baseline, timeoutMs: config.timeoutMs, maxAttempts: config.maxAttempts,
    expectedFailure: config.verification.expectedFailure,
    commandFingerprint: verification.commandFingerprint, environmentFingerprint: verification.environmentFingerprint,
  })
  function select(ticket: Ticket, origin: Trigger) {
    if (ticket.speculative || ticket.originTriggerId !== origin.id || ticket.mandate.strength !== 'explicit'
      || ticket.mandate.actor.source !== 'cli' || ticket.mandate.actor.id !== 'you'
      || origin.threads.length !== 1 || origin.threads[0]?.source !== 'cli'
      || !origin.threads[0].id.startsWith('trg_workflow_') || !selectsLocalBugFix(id, origin)) return undefined
    return selection
  }
  return {
    projectId: id, admissionFingerprint, requireInboxBinding: true, leaseMs: config.leaseMs, verification,
    ...(implementation && { implementation: { ...implementation,
      implement: (run: Parameters<typeof implementation.implement>[0], claim: Parameters<typeof implementation.implement>[1],
        signal: AbortSignal, context: Parameters<typeof implementation.implement>[3]) => {
        const request = /^workflow\s+bug-fix\s+(\S+)\s+([\s\S]+)$/.exec(context.task.trim())
        if (request?.[1] !== id || !request[2]) throw new Error('invalid local workflow task binding')
        return implementation.implement(run, claim, signal, { ...context, task: request[2] })
      },
    } }),
    select,
    authorize(ticket: Ticket, origin: Trigger, requested: typeof selection): boolean {
      if (select(ticket, origin) !== requested) return false
      try {
        return JSON.stringify(loadNativeBugFixConfig(home)) === identity
      } catch {
        return false
      }
    },
  }
}
