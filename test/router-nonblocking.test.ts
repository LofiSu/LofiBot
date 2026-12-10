import { afterEach, expect, it } from 'vitest'
import { MockModel } from '../src/harness/model.ts'
import { isConversationTicket } from '../src/core/conversation.ts'
import type { Runtime } from '../src/runtime.ts'
import type { Ticket, Trigger } from '../src/shared/types.ts'
import { freshRuntime, shutdown } from './fixtures.ts'
import { field, lastPrompt, ScriptedModel } from './scripted-model.ts'

const runtimes: Runtime[] = []
afterEach(async () => { for (const runtime of runtimes.splice(0)) await shutdown(runtime) })

function direct(id: string, text: string): Trigger {
  return {
    id, source: 'im', threads: [{ source: 'im', id: 'feishu:oc_p2p' }], actor: { source: 'im', id: 'ou_user' },
    human: true, addressed: 'direct', at: new Date().toISOString(), text,
    channel: { source: 'im', thread: 'feishu:oc_p2p', address: { provider: 'feishu', chat_id: 'oc_p2p', message_id: id } }, meta: {},
  }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/** Tool results the Router already received in the current turn only (the transcript replays earlier turns). */
function turnTools(request: { messages: Array<{ role: string; name?: string }> }): string[] {
  const last = request.messages.map(message => message.role).lastIndexOf('user')
  return request.messages.slice(last + 1).filter(message => message.role === 'tool').map(message => message.name ?? '')
}

/**
 * The owner must be able to keep talking while a Worker runs. The Router only
 * answers and dispatches; it must never be held by the Worker's execution.
 */
it('answers a second message immediately while the first message\'s Worker is still running', async () => {
  let releaseWorker!: () => void
  const workerGate = new Promise<void>(resolve => { releaseWorker = resolve })
  let workerStarted = false
  const model = new ScriptedModel(async request => {
    if (request.role === 'worker') { workerStarted = true; await workerGate; return { text: 'worker finished' } }
    if (request.role !== 'router') return { text: 'noop' }
    const prompt = lastPrompt(request)
    if (!prompt.startsWith('CONVERSATION_INBOUND')) return { text: 'noop' }
    const done = turnTools(request)
    const thread = 'im:feishu:oc_p2p'
    const longTask = prompt.includes('收盘日报')
    if (!done.includes('reply_user')) {
      return { toolCalls: [{ id: 'reply', name: 'reply_user', args: {
        ticketId: field(prompt, 'conversationTicketId'), text: longTask ? '好的，我安排去做。' : '在的。', purpose: 'progress', thread } }] }
    }
    if (longTask && !done.includes('dispatch_work')) {
      return { toolCalls: [{ id: 'dispatch', name: 'dispatch_work', args: {
        triggerId: field(prompt, 'triggerId'), conversationTicketId: field(prompt, 'conversationTicketId'), title: '收盘日报', scope: '生成收盘日报', thread } }] }
    }
    return { text: 'done' }
  })
  const runtime = freshRuntime({
    model, allowMockModel: true, batchWindowMs: 0, jobDelayMs: 0,
    env: { ...process.env, LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_ACTOR_ALLOWLIST: 'ou_user' },
  })
  runtime.start({ inbox: true, assessPending: false })
  runtimes.push(runtime)
  void MockModel

  const t0 = Date.now()
  const mark = (label: string) => process.stderr.write(`[timeline +${Date.now() - t0}ms] ${label}\n`)
  // A hang must fail fast and say which step hung, not time out the whole test.
  const within = <T>(label: string, ms: number, work: Promise<T>): Promise<T> => Promise.race([work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} still pending after ${ms}ms`)), ms))])
  try {
    mark('submit m1')
    expect(await within('first message submit', 20_000, runtime.submitInboxTrigger(direct('m1', '帮我写今天的收盘日报'), 30_000))).toBe('stored')
    mark('m1 stored')
    // The Worker is now running (and stays blocked on workerGate).
    for (let waited = 0; !workerStarted && waited < 10_000; waited += 50) await sleep(50)
    expect(workerStarted).toBe(true)

    const started = Date.now()
    mark('submit m2 (worker blocked)')
    const second = await within('second message submit', 15_000, runtime.submitInboxTrigger(direct('m2', '在吗？'), 30_000))
    const elapsed = Date.now() - started
    mark(`m2 returned ${second} after ${elapsed}ms`)
    expect(second).toBe('stored')
    expect(runtime.store.listReplies().some(reply => reply.text === '在的。')).toBe(true)
    // An instant reply, not one that waited for the Worker.
    expect(elapsed).toBeLessThan(3_000)
    const work = runtime.store.listDocs<Ticket>('ticket').find(ticket => !isConversationTicket(ticket))!
    expect(work.ended).toBeUndefined() // the Worker is still running
  } finally {
    releaseWorker()
  }
}, 60_000)
