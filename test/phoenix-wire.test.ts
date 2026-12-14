import http from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { createAgentTracing } from '../src/harness/tracing.ts'

it('exports Phoenix-compatible OTLP HTTP protobuf to the configured local receiver', async () => {
  const requests: { type: string | undefined; url: string | undefined; body: Buffer }[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push({ type: req.headers['content-type'], url: req.url, body: Buffer.concat(chunks) })
      res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing receiver address')
  const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1', LOFIBOT_TRACE_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces` }, text => text.replaceAll('wire-secret', '[redacted]'))!
  try {
    await tracing.run('model.complete', 'LLM', {}, { content: 'wire-secret' }, async () => ({ text: 'done' }))
    await tracing.flush()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.type).toBe('application/x-protobuf')
    expect(requests[0]!.url).toBe('/v1/traces')
    expect(requests[0]!.body.toString()).toContain('openinference.span.kind')
    expect(requests[0]!.body.toString()).toContain('[redacted]')
    expect(requests[0]!.body.toString()).not.toContain('wire-secret')
  } finally { await tracing.shutdown(); server.close(); await once(server, 'close') }
})
