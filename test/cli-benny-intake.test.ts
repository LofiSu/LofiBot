import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { expect, it, vi } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

it('records one authentic Slack thread through the resident CLI without logging its text', async () => {
  const home = tempHome()
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback port')
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'serve'], {
    env: {
      PATH: process.env.PATH, HOME: home, LOFIBOT_HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: '1', CI: 'true',
      LOFIBOT_ALLOW_MOCK_FIXTURE: '1', LOFIBOT_BENNY_SLACK_PORT: String(address.port),
      LOFIBOT_BENNY_SLACK_SIGNING_SECRET: 'fixture', LOFIBOT_BENNY_SLACK_APP_ID: 'AAPP',
      LOFIBOT_BENNY_SLACK_WORKSPACE: 'TTEAM', LOFIBOT_BENNY_SLACK_CHANNELS: 'CPRODUCT', LOFIBOT_BENNY_PROJECT: 'product',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout.on('data', chunk => { log += String(chunk) })
  proc.stderr.on('data', chunk => { log += String(chunk) })
  try {
    await vi.waitFor(() => expect(log).toContain('Slack intake listening'), { timeout: 15_000 })
    const event = { type: 'message', user: 'UREPORTER', channel: 'CPRODUCT', ts: '100.000001', text: 'fixture private report' }
    const endpoint = `http://127.0.0.1:${address.port}/benny/slack/events`
    const send = (payload: typeof event & { thread_ts?: string }, signed = true) => {
      const body = JSON.stringify({ type: 'event_callback', team_id: 'TTEAM', api_app_id: 'AAPP', event: payload })
      const timestamp = String(Math.floor(Date.now() / 1_000))
      const signature = 'v0=' + createHmac('sha256', 'fixture').update(`v0:${timestamp}:${body}`).digest('hex')
      return fetch(endpoint, { method: 'POST', body, headers: signed ? {
        'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature,
      } : {} })
    }
    expect((await send(event, false)).status).toBe(401)
    expect((await send({ ...event, thread_ts: event.ts, ts: '100.000002', text: 'fixture private reply' })).status).toBe(200)
    expect((await send(event)).status).toBe(200)
    expect((await send(event)).status).toBe(200)
    const store = Store.openReadOnly(home)
    try {
      expect(store.listDocs('benny_report')).toMatchObject([{
        text: event.text, origin: { channel: 'CPRODUCT', thread: event.ts, message: event.ts },
        followUps: [{ message: '100.000002', text: 'fixture private reply' }],
      }])
    } finally {
      store.close()
    }
    expect(log).not.toContain('fixture private')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit')
      proc.kill('SIGTERM')
      const timer = setTimeout(() => proc.kill('SIGKILL'), 3_000)
      try { await exited } finally { clearTimeout(timer) }
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 28_000)
