import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer, type Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback address')
  return address.port
}

async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

it.each(['classify', 'redirect', 'rotate-key', 'oversized-success', 'oversized-error'])('runs signed Slack intake against a loopback model (%s)', async mode => {
  const home = tempHome()
  const payloads: string[] = []
  let forwarded = 0
  const receiver = createServer((_req, res) => {
    forwarded += 1
    res.writeHead(400).end()
  })
  const receiverPort = mode === 'redirect' ? await listen(receiver) : undefined
  let rejectRequests = mode === 'rotate-key'
  const oversized = mode === 'oversized-success' || mode === 'oversized-error'
  let cancelledOversized = 0
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    payloads.push(body)
    if (receiverPort !== undefined) {
      res.writeHead(307, { location: `http://127.0.0.1:${receiverPort}` }).end()
      return
    }
    if (oversized) {
      res.once('close', () => { if (!res.writableEnded) cancelledOversized += 1 })
      res.writeHead(mode === 'oversized-success' ? 200 : 502, { 'Content-Type': 'application/json' })
      // Leave the body open so only a streaming bound or immediate cancellation can settle the request.
      res.write(Buffer.alloc(80 * 1024, 'a'))
      return
    }
    if (rejectRequests) {
      res.writeHead(502).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: '{"kind":"defect","summary":"Wrong count"}' } }],
    }))
  })
  const modelPort = await listen(model)
  const reservation = createServer()
  const slackPort = await listen(reservation)
  await close(reservation)
  const base = `http://127.0.0.1:${modelPort}`
  const start = (key: string) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'serve'], {
      env: {
        PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
        LOFIBOT_API_BASE: base, LOFIBOT_API_KEY: key, LOFIBOT_API_MODEL: 'fixture',
        LOFIBOT_BENNY_AUTO_TRIAGE: '1', LOFIBOT_BENNY_MODEL_BASE: base,
        LOFIBOT_BENNY_SLACK_PORT: String(slackPort), LOFIBOT_BENNY_SLACK_SIGNING_SECRET: 'fixture',
        LOFIBOT_BENNY_SLACK_APP_ID: 'AAPP', LOFIBOT_BENNY_SLACK_WORKSPACE: 'TTEAM',
        LOFIBOT_BENNY_SLACK_CHANNELS: 'CPRODUCT', LOFIBOT_BENNY_PROJECT: 'product',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    proc.stdout.on('data', chunk => { output += String(chunk) })
    proc.stderr.on('data', chunk => { output += String(chunk) })
    return { proc, output: () => output }
  }
  const stop = async ({ proc }: ReturnType<typeof start>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    const killTimer = setTimeout(() => proc.kill('SIGKILL'), 2_000)
    try {
      await exited
    } finally {
      clearTimeout(killTimer)
    }
  }
  let server = start('fixture-original-key')
  try {
    await vi.waitFor(() => expect(server.output()).toContain('Slack intake listening'), { timeout: 8_000 })
    const body = JSON.stringify({ type: 'event_callback', team_id: 'TTEAM', api_app_id: 'AAPP',
      event: { type: 'message', user: 'UREPORTER', channel: 'CPRODUCT', ts: '100.000001',
        text: 'Wrong count. Contact user@example.test.' } })
    const ts = String(Math.floor(Date.now() / 1_000))
    const signature = 'v0=' + createHmac('sha256', 'fixture').update(`v0:${ts}:${body}`).digest('hex')
    const url = `http://127.0.0.1:${slackPort}/benny/slack/events`
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(url, { method: 'POST', body, headers: {
        'x-slack-request-timestamp': ts, 'x-slack-signature': signature,
      } })
      expect(response.status).toBe(200)
    }
    if (mode === 'rotate-key') {
      await vi.waitFor(() => expect(server.output()).toContain('Benny triage failed'), { timeout: 8_000 })
      await stop(server)
      const requestsBeforeRestart = payloads.length
      expect(requestsBeforeRestart).toBeGreaterThan(0)
      rejectRequests = false
      const db = new DatabaseSync(path.join(home, 'lofibot.db'), { readOnly: true })
      try {
        // Serve claims due Inbox events at startup and then on a 60 s pulse.
        // Restart after the retry is due so the startup drain claims it.
        const retryAt = Number((db.prepare("SELECT ready_at AS readyAt FROM inbox_events WHERE source = 'benny-triage'")
          .get() as { readyAt: number }).readyAt)
        await new Promise(resolve => setTimeout(resolve, Math.max(0, retryAt - Date.now() + 100)))
        server = start('fixture-replacement-key')
        // A mismatch defers the claimed event without requesting another provider.
        const queued = db.prepare("SELECT ready_at AS readyAt FROM inbox_events WHERE source = 'benny-triage' AND run_id IS NULL")
        await vi.waitFor(() => {
          expect(payloads).toHaveLength(requestsBeforeRestart)
          expect(Number(queued.get()?.readyAt)).toBeGreaterThan(Date.now() + 8_000)
        }, { timeout: 15_000 })
      } finally {
        db.close()
      }
      expect(server.output()).not.toContain('fixture-replacement-key')
      const inspect = Store.openReadOnly(home)
      try {
        expect(inspect.listDocs('benny_report')).toHaveLength(1)
        expect(inspect.listDocs<{ classification?: unknown }>('benny_report')[0]!.classification).toBeUndefined()
      } finally {
        inspect.close()
      }
      return
    }
    if (mode === 'redirect' || oversized) {
      await vi.waitFor(() => expect(server.output()).toContain('Benny triage failed'), { timeout: 8_000 })
      expect(payloads.length).toBeGreaterThan(0)
      expect(forwarded).toBe(0)
      if (oversized) await vi.waitFor(() => expect(cancelledOversized).toBeGreaterThan(0))
      const inspect = Store.openReadOnly(home)
      try {
        expect(inspect.listDocs<{ classification?: unknown }>('benny_report')).toHaveLength(1)
        expect(inspect.listDocs<{ classification?: unknown }>('benny_report')[0]!.classification).toBeUndefined()
      } finally {
        inspect.close()
      }
      return
    }
    await vi.waitFor(() => {
      const inspect = Store.openReadOnly(home)
      try {
        expect(inspect.listDocs('benny_report')).toMatchObject([{ classification: { kind: 'defect', summary: 'Wrong count' } }])
      } finally {
        inspect.close()
      }
    }, { timeout: 8_000 })
    expect(payloads).toHaveLength(1)
    expect(JSON.parse(payloads[0]!).tools).toEqual([])
    expect(payloads[0]).toContain('[redacted]')
    expect(payloads[0]).not.toContain('user@example.test')
  } finally {
    await stop(server)
    await close(model)
    if (receiverPort !== undefined) await close(receiver)
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 40_000)
