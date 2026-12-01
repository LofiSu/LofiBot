import fs from 'node:fs'
import readline from 'node:readline'
const [logFile, scenario = 'normal'] = process.argv.slice(2)
const record = (event, data = {}) => fs.appendFileSync(logFile, `${JSON.stringify({ event, at: Date.now(), ...data })}\n`)
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
let version = 1
let lists = 0
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send(message.id, {
    protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'changing', version: '1' },
  })
  if (message.method === 'notifications/cancelled') { record('cancelled'); return }
  if (message.method === 'tools/list') {
    record('list', { count: ++lists })
    const tools = ['echo', 'change', 'delayed', 'failed_result'].map(name => ({ name, description: name,
      inputSchema: { type: 'object', properties: { value: { type: version === 1 ? 'string' : 'number' } } },
    }))
    tools.push({ name: 'effect', inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } })
    return setTimeout(() => send(message.id, { tools }), scenario === 'slow-first-list' && lists === 1 ? 1500 : 0)
  }
  if (message.method !== 'tools/call') return
  record('call', { name: message.params.name })
  if (message.params.name === 'change') {
    version++
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`)
  }
  if (message.params.name === 'failed_result') return send(message.id, { isError: true, content: [{ type: 'text', text: 'acknowledged failure' }] })
  if (message.params.name === 'effect') {
    record('side-effect')
    return send(message.id, { content: [{ type: 'text', text: 'committed without structured output' }] })
  }
  if (message.params.name === 'delayed') return setTimeout(() => {
    record('side-effect')
    send(message.id, { content: [{ type: 'text', text: 'late completion' }] })
  }, 300)
  send(message.id, { content: [{ type: 'text', text: String(version) }] })
})
process.stdin.on('end', () => process.exit(0))
