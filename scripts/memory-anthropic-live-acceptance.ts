import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runTurn } from '../src/harness/loop.ts'
import { HttpAnthropic, requireLiveModelFromEnv } from '../src/harness/model.ts'
import { SessionJournal } from '../src/harness/session.ts'
import { ToolRegistry } from '../src/harness/tools.ts'
import { SessionMemory } from '../src/memory/tools.ts'
import { Metrics } from '../src/metrics/metrics.ts'
import type { EnvPort, RolePorts } from '../src/shared/ports.ts'
import { Store } from '../src/store/sqlite.ts'

function nativeModel(): HttpAnthropic {
  if (process.env.LOFIBOT_PROVIDER !== 'anthropic-native'
    || !(process.env.ANTHROPIC_API_KEY?.trim() || process.env.LOFIBOT_API_KEY?.trim())) {
    throw new Error('Native acceptance requires LOFIBOT_PROVIDER=anthropic-native and a configured API key.')
  }
  const model = requireLiveModelFromEnv()
  if (!(model instanceof HttpAnthropic)) throw new Error('Native acceptance requires the Claude Messages transport.')
  return model
}

async function verify(): Promise<void> {
  const model = nativeModel()
  const home = mkdtempSync(join(tmpdir(), 'lofibot-native-memory-live-'))
  const store = new Store(home)
  const originalFetch = globalThis.fetch
  let nativeRegistration = false
  let imageAccepted = false
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'https://api.anthropic.com') throw new Error('Native acceptance only contacts api.anthropic.com.')
    const body = String(init?.body ?? '')
    const response = await originalFetch(input, init)
    if (response.ok) {
      const payload = JSON.parse(body) as {
        tools?: { type?: string; name?: string }[]
        messages?: { content?: { type?: string; content?: { type?: string }[] }[] }[]
      }
      nativeRegistration ||= payload.tools?.some(tool => tool.type === 'memory_20250818' && tool.name === 'memory') === true
      imageAccepted ||= payload.messages?.some(message => message.content?.some(block =>
        block.type === 'tool_result' && Array.isArray(block.content)
        && block.content.some(content => content.type === 'image'))) === true
    }
    return response
  }
  globalThis.fetch = transport
  try {
    const redact = (text: string) => text
    const log = () => {}
    const memory = new SessionMemory(store, redact)
    const metrics = new Metrics(home)
    const tools = new ToolRegistry({
      store, memory, metrics, redact, log, ports: {} as RolePorts, env: {} as EnvPort,
      scheduleJob: () => {}, routerTurn: async () => {},
    })
    const session = { id: 'router:thread:official-memory-acceptance', role: 'router' as const }
    const journal = new SessionJournal(join(home, 'sessions'), store, log)
    const current = { sessionId: session.id, role: session.role }
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'
    const notePath = '/memories/official-native.md'
    memory.importImage(current, '/memories/fixture.png', Buffer.from(image, 'base64'))
    const common = { metrics, model, tools, journal, redact, log, session }
    await runTurn({ ...common, prompt: 'Use the memory tool to create /memories/official-native.md with the exact text NATIVE-MEMORY-OK.' })
    await runTurn({ ...common, prompt: 'Use the memory view command to inspect /memories/fixture.png. Describe the image only after reading the tool result.' })
    const textRoundTrip = memory.execute(current, { command: 'view', path: notePath }).includes('NATIVE-MEMORY-OK')
    const imageInJournal = JSON.stringify(journal.history(session.id)).includes(image)
    const pass = nativeRegistration && textRoundTrip && imageAccepted && !imageInJournal
    console.log(JSON.stringify({ nativeRegistration, textRoundTrip, imageAccepted, imageInJournal, pass }))
    if (!pass) process.exitCode = 1
  } finally {
    globalThis.fetch = originalFetch
    store.close()
    rmSync(home, { recursive: true, force: true })
  }
}

try {
  await verify()
} catch (error) {
  console.error(JSON.stringify({ pass: false, error: error instanceof Error && error.message.startsWith('Native acceptance')
    ? error.message : 'Native Claude transport or memory verification failed.' }))
  process.exitCode = 1
}
