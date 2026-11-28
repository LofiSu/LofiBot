import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { expect, it } from 'vitest'
import { tempHome } from './fixtures.ts'

function worker(home: string, mode: 'seed' | 'restart'): ChildProcess {
  return fork('test/helpers/inbox-os-child.ts', [home, mode], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
}

it('recovers a claimed inbox event and its original job after SIGKILL', async () => {
  const home = tempHome()
  const first = worker(home, 'seed')
  let second: ChildProcess | undefined
  async function stop(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  try {
    const [claimed] = await once(first, 'message', { signal: AbortSignal.timeout(10_000) })
    expect(claimed).toMatchObject({ jobId: expect.any(String) })
    second = worker(home, 'restart')
    const [status] = await once(second, 'message', { signal: AbortSignal.timeout(10_000) })
    expect(status).toEqual({ standby: true, recovered: false })

    await stop(first)
    const afterTakeover = once(second, 'message', { signal: AbortSignal.timeout(10_000) })
    second.send({ resume: true })
    const [observed] = await afterTakeover
    expect(observed).toEqual({ delivered: 1, jobs: [{ id: claimed.jobId, status: 'stopped' }], recovered: true })
  } finally {
    await Promise.all([stop(first), second ? stop(second) : undefined])
    rmSync(home, { recursive: true, force: true })
  }
})
