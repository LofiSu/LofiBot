import { UserError } from '../shared/errors.ts'

const PROFILE_KEYS = ['harness', 'provider', 'model', 'dataDestination'] as const
type ProfileKey = typeof PROFILE_KEYS[number]
type DeclaredProfile = Record<ProfileKey, string>

export interface SpecialistRouting {
  capabilities: string[]
  profile: DeclaredProfile
}

export interface SpecialistLimits {
  timeoutMs: number
  maxOutputBytes: number
}

interface SpecialistCandidate {
  id: string
  routing?: SpecialistRouting & SpecialistLimits
}

const CAPABILITY = /^[a-z][a-z0-9_-]{0,31}$/
const PROFILE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/

function fields(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UserError(`${label} must be an object`)
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !allowed.includes(key))) {
    throw new UserError(`${label} has an unsupported field`)
  }
  return record
}

function capability(value: unknown): string {
  if (typeof value !== 'string' || !CAPABILITY.test(value)) {
    throw new UserError('specialist capability must be a lowercase tag')
  }
  return value
}

function declaredProfile(value: unknown): DeclaredProfile {
  const profile = fields(value, 'specialist declared profile', PROFILE_KEYS)
  const entries = PROFILE_KEYS.map(key => {
    const label = profile[key]
    if (typeof label !== 'string' || !PROFILE_VALUE.test(label)) {
      throw new UserError(`specialist declared profile needs a valid ${key}`)
    }
    return [key, label] as const
  })
  return Object.fromEntries(entries) as DeclaredProfile
}

export function normalizeSpecialistRouting(value: unknown): SpecialistRouting {
  const routing = fields(value, 'local specialist routing', ['capabilities', 'profile'])
  const list = routing.capabilities
  if (!Array.isArray(list) || list.length === 0 || list.length > 16) {
    throw new UserError('local specialist routing needs 1 to 16 capabilities')
  }
  const capabilities = list.map(capability)
  if (new Set(capabilities).size !== capabilities.length) {
    throw new UserError('local specialist routing has duplicate capabilities')
  }
  return { capabilities, profile: declaredProfile(routing.profile) }
}

function maximum(value: unknown, label: string): number {
  if (value === undefined) return Number.MAX_SAFE_INTEGER
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new UserError(`${label} must be a positive integer`)
  }
  return value
}

export function selectLocalSpecialist(candidates: readonly SpecialistCandidate[], value: unknown) {
  const request = fields(value, 'specialist requirements', [
    'capability', 'declaredProfile', 'maxTimeoutMs', 'maxOutputBytes', 'requireVerifiedProfile',
  ])
  if (request.requireVerifiedProfile !== undefined && request.requireVerifiedProfile !== false) {
    throw new UserError('local specialist routing cannot guarantee a verified execution profile')
  }
  const taskCapability = capability(request.capability)
  const profile = declaredProfile(request.declaredProfile)
  const timeout = maximum(request.maxTimeoutMs, 'maxTimeoutMs')
  const output = maximum(request.maxOutputBytes, 'maxOutputBytes')
  const matching = [...candidates].sort((left, right) => left.id.localeCompare(right.id, 'en')).find(({ routing }) =>
    routing && routing.capabilities.includes(taskCapability)
      && PROFILE_KEYS.every(key => routing.profile[key] === profile[key])
      && routing.timeoutMs <= timeout && routing.maxOutputBytes <= output,
  )
  if (!matching?.routing) throw new UserError('no eligible local specialist matches the task requirements')
  return {
    agent: matching.id,
    selection: {
      capability: taskCapability,
      profile: matching.routing.profile,
      assurance: 'owner_declared' as const,
      timeoutMs: matching.routing.timeoutMs,
      maxOutputBytes: matching.routing.maxOutputBytes,
    },
  }
}
