import { once } from 'node:events'
import { imTrigger } from '../../src/channels/im.ts'
import { Runtime } from '../../src/runtime.ts'
import { ScriptedModel } from '../scripted-model.ts'

const [home, mode] = process.argv.slice(2)
if (!home || !process.send) throw new Error('expected inbox test workspace and IPC')
const runtime = Runtime.create({
  home,
  model: new ScriptedModel(() => ({ text: 'Done' })),
  jobDelayMs: 0,
})

if (mode === 'seed') {
  runtime.harness.conversationTurn = async () => {
    const job = runtime.store.createJob({ sessionId: 'worker_removed', ticketId: 'removed', name: 'interrupted job' })
    process.send!({ jobId: job.id })
    await new Promise<void>(() => {})
  }
  runtime.start({ inbox: true })
  runtime.acceptInboxTrigger({
    ...imTrigger({ id: 'os-inbox-event', thread: 'private', text: 'Hello' }),
    addressed: 'direct',
  }, 'feishu')
} else {
  let delivered = 0
  let recoveryCalls = 0
  const recover = runtime.engine.recoverInterrupted.bind(runtime.engine)
  runtime.engine.recoverInterrupted = () => {
    recoveryCalls += 1
    return recover()
  }
  runtime.harness.conversationTurn = async () => { delivered += 1 }
  runtime.start({ inbox: true })
  await runtime.drainInbox()
  const advance = once(process, 'message')
  process.send({ standby: true, recovered: recoveryCalls > 0 })
  await advance
  await runtime.drainInbox()
  await runtime.drainInbox()
  await runtime.jobsSettled() // the recovered job is stopped by Worker-phase settling, not by the inbox
  const jobs = runtime.store.listJobs().map(job => ({ id: job.id, status: job.status }))
  const recovered = recoveryCalls > 0
  await runtime.finish()
  process.send({ delivered, jobs, recovered }, () => process.disconnect())
}
