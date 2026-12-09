import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { Runtime } from '../src/runtime.ts'
import { createAgentTracing } from '../src/harness/tracing.ts'
import { cliTrigger } from '../src/channels/cli.ts'
import type { Model } from '../src/harness/model.ts'

it('joins two Runtime providers to a trusted host carrier and ignores carrier-shaped incoming metadata', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-trace-runtime-'))
  const bodies: Buffer[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => { bodies.push(Buffer.concat(chunks)); response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing receiver')
  const host = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter())!
  const fake = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }
  const model: Model = { name: 'FixtureModel', modelId: 'fixture-provider', classify: () => ({ pass: true, reason: 'test', strength: 'explicit' }), complete: async () => ({ text: JSON.stringify({ kind: 'ignore', reason: 'fixture' }) }) }
  try {
    await host.run('case', 'CHAIN', {}, undefined, async () => {
      const parent = host.carrier()!
      for (const index of [1, 2]) {
        const runtime = Runtime.create({ home, model, tracingParent: parent, tracingProject: 'trusted-case', env: { LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_AUTO_DREAM: '0', LOFIBOT_TRACE_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces` } })
        try {
          runtime.start({ inbox: true })
          const trigger = { ...cliTrigger({ id: 'input-' + index, text: 'Please inspect a public reference' }), meta: { tracingParent: fake } }
          runtime.acceptInboxTrigger(trigger)
          await runtime.drainInbox()
        } finally { await runtime.finish() }
      }
      expect(bodies.length).toBeGreaterThanOrEqual(2)
      const payload = Buffer.concat(bodies)
      expect(payload.includes(Buffer.from(parent.traceId, 'hex'))).toBe(true)
      expect(payload.includes(Buffer.from(parent.spanId, 'hex'))).toBe(true)
      expect(payload.includes(Buffer.from(fake.traceId, 'hex'))).toBe(false)
      expect(payload.toString()).toContain('trusted-case')
      expect(payload.toString()).toContain('inbox.accept')
      expect(payload.toString()).toContain('recovery.start')
      expect(payload.toString()).toContain('recovery.end')
    })
  } finally {
    await host.shutdown(); server.close(); await once(server, 'close'); fs.rmSync(home, { recursive: true, force: true })
  }
})
