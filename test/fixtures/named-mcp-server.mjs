import fs from 'node:fs'
import readline from 'node:readline'
const [logFile, rawNames] = process.argv.slice(2)
const names = JSON.parse(rawNames)
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
const record = event => fs.appendFileSync(logFile, `${JSON.stringify(event)}\n`)
let version = 1
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send(message.id, {
    protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'named-fixture', version: '1' },
  })
  if (message.method === 'tools/list') {
    record({ event: 'list', version })
    return send(message.id, { tools: [...names, 'change'].map(name => ({ name,
      inputSchema: { type: 'object', properties: { value: { type: version === 1 ? 'string' : 'number' } } },
    })) })
  }
  if (message.method !== 'tools/call') return
  record({ event: 'call', name: message.params.name, args: message.params.arguments })
  if (message.params.name === 'change') {
    version++
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`)
  }
  return send(message.id, { content: [{ type: 'text', text: JSON.stringify({ name: message.params.name, version }) }] })
})
process.stdin.on('end', () => process.exit(0))
