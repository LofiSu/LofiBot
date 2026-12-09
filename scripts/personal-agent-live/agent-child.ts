import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { Runtime } from '../../src/runtime.ts'
import { requireLiveModelFromEnv } from '../../src/harness/model.ts'
import { Outbox } from '../../src/channels/outbox-adapter.ts'
import type { TraceCarrier } from '../../src/shared/trace.ts'

interface ChildConfig { home: string; evidence: string; parent?: TraceCarrier; project: string; env: NodeJS.ProcessEnv }
const config: ChildConfig = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const loader = createRequire(import.meta.url).resolve('tsx')
const env = { ...config.env, ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('LOFIBOT_API_') || key === 'LOFIBOT_PROVIDER')) }
const runtime = Runtime.create({ home: config.home, model: requireLiveModelFromEnv(env), env,
  watchdogIntervalMs: 1000, stuckMs: 300_000, tracingParent: config.parent, tracingProject: config.project,
  prompts: { user: 'Fictional acceptance owner: Chinese, Asia/Shanghai, likes concise evidenced Agent Infra reports.', instructions: 'Public read-only acceptance. No external delivery, publication, account access or trading. Preserve task evidence and artifact absolute paths.' },
  mcpServers: [{ name: 'public', command: process.execPath, args: ['--import', loader, fileURLToPath(new URL('./source-server.ts', import.meta.url))], env: { LOFIBOT_CASE_SOURCES: path.join(config.evidence, 'sources') } }],
})
const outbox = new Outbox(runtime.store, [{ channel: 'im', async send(row) {
  appendFileSync(path.join(config.evidence, 'local-delivery.jsonl'), JSON.stringify({ at: new Date().toISOString(), channel: 'controlled local test; not Feishu', row }) + '\n', { mode: 0o600 })
  return { externalId: `local-${row.id}` }
} }])
let closing = false
async function close() {
  if (closing) return
  closing = true
  outbox.stop()
  await runtime.drain()
  await outbox.flush()
  await runtime.finish()
  process.send?.({ type: 'stopped', pid: process.pid, at: new Date().toISOString() })
  process.disconnect?.()
}
process.on('SIGTERM', () => { void close().finally(() => process.exit()) })
process.on('SIGINT', () => { void close().finally(() => process.exit()) })
process.on('message', async (message: { type: string; text?: string; id?: string }) => {
  try {
    if (message.type === 'stop') { await close(); return }
    if (message.type === 'submit' && message.text && message.id) {
      const id = message.id
      const result = await runtime.submitInboxTrigger({ id, source: 'im', threads: [{ source: 'im', id: 'feishu:oc_acceptance' }], actor: { source: 'im', id: 'acceptance-owner' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: message.text,
        channel: { source: 'im', thread: 'feishu:oc_acceptance', address: { provider: 'feishu', chat_id: 'oc_acceptance', message_id: id } }, meta: {} })
      await runtime.drain()
      await outbox.flush()
      process.send?.({ type: 'settled', result, pid: process.pid, at: new Date().toISOString() })
    }
  } catch { process.send?.({ type: 'error', reason: 'Child operation failed; inspect retained runtime logs', at: new Date().toISOString() }) }
})
runtime.start({ inbox: true, routines: true, proactive: false, connectors: false })
outbox.start()
process.send?.({ type: 'ready', pid: process.pid, at: new Date().toISOString() })
