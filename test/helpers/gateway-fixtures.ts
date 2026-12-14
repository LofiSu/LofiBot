import { createServer, type Server } from 'node:http'
import { startGatewayServer, type GatewayHandle } from '../../src/gateway/server.ts'
import type { GatewayProvider } from '../../src/gateway/config.ts'

export function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') { reject(new Error('no address')); return }
      resolve(address.port)
    })
  })
}

export function gatewayFixtures(cleanup: Array<() => Promise<void>>): {
  startFakeUpstream: () => Promise<number>
  startGateway: (providers: GatewayProvider[]) => Promise<GatewayHandle>
} {
  return {
    async startFakeUpstream() {
      const server = createServer((req, res) => {
        let raw = ''
        req.on('data', chunk => { raw += String(chunk) })
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'fake',
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }))
        })
      })
      const port = await listen(server)
      cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
      return port
    },
    async startGateway(providers) {
      const handle = await startGatewayServer({ host: '127.0.0.1', port: 0, token: 'tok', providers })
      cleanup.push(() => handle.close())
      return handle
    },
  }
}
