import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MockModel, requireLiveModelFromEnv, type Model } from '../src/harness/model.ts'
import { Runtime, type RuntimeOptions } from '../src/runtime.ts'

export function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-'))
}

function resolveFixtureModel(explicit?: Model, allowMockModel = false): Model {
  if (explicit) {
    if (explicit.name === 'MockModel' && !allowMockModel && process.env.LOFIBOT_ALLOW_MOCK_FIXTURE !== '1') {
      throw new Error('freshRuntime refuses MockModel; configure LOFIBOT_API_* for a live model')
    }
    return explicit
  }
  // The default test command opts into offline fixtures.
  if (process.env.LOFIBOT_ALLOW_MOCK_FIXTURE === '1') {
    return new MockModel()
  }
  return requireLiveModelFromEnv()
}

/**
 * Live test commands require an explicitly configured model.
 * Set LOFIBOT_ALLOW_MOCK_FIXTURE=1 for offline fixture mode.
 */
export function freshRuntime(opts: Partial<RuntimeOptions> & { allowMockModel?: boolean } = {}): Runtime {
  const { model: explicitModel, jobDelayMs, watchdogIntervalMs, stuckMs, home, allowMockModel, ...rest } = opts
  const model = resolveFixtureModel(explicitModel, allowMockModel)
  const live = model.name !== 'MockModel'
  return Runtime.create({
    home: home ?? tempHome(),
    model,
    jobDelayMs: jobDelayMs ?? (live ? 250 : 0),
    watchdogIntervalMs: watchdogIntervalMs ?? 60_000,
    stuckMs: stuckMs ?? 60_000,
    ...rest,
  })
}

export async function settleWithDeadline(runtime: Runtime, ms = 90_000): Promise<'settled' | 'deadline'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'deadline'>(resolve => {
    timer = setTimeout(() => resolve('deadline'), ms)
  })
  try {
    const result = await Promise.race([
      runtime.jobsSettled().then(() => 'settled' as const),
      deadline,
    ])
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function shutdown(runtime: Runtime): Promise<void> {
  if (!runtime.store.isOpen) return
  runtime.daemon.stop()
  await settleWithDeadline(runtime, 15_000).catch(() => undefined)
  if (runtime.store.isOpen) runtime.store.close()
}
