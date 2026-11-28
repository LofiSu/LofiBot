import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import { expect, it } from 'vitest'
import { receiveBennySlackEvent, startBennySlackListener } from '../src/channels/benny-slack.ts'
import { BennyReports } from '../src/core/workflow-benny-report.ts'
import { Store } from '../src/store/sqlite.ts'
import { tempHome } from './fixtures.ts'

it('accepts a signed Slack report only from the pinned app, workspace, and channel', () => {
  const home = tempHome()
  const store = new Store(home)
  try {
    const reports = new BennyReports(store, () => true)
    const config = { signingSecret: 'fixture', appId: 'AAPP', workspace: 'TTEAM',
      channels: new Map([['CPRODUCT', { owner: 'owner', project: 'product' }]]) }
    const event = { type: 'message', channel: 'CPRODUCT', user: 'UREPORTER', ts: '100.000001', text: 'List count is wrong' }
    const envelope = { type: 'event_callback', team_id: 'TTEAM', api_app_id: 'AAPP', event }
    const signed = (data: unknown) => {
      const body = Buffer.from(JSON.stringify(data))
      const timestamp = '1000'
      return { body, timestamp, signature: 'v0=' + createHmac('sha256', config.signingSecret)
        .update(`v0:${timestamp}:`).update(body).digest('hex') }
    }
    const receive = (input: ReturnType<typeof signed>, now = 1_000_000) => receiveBennySlackEvent(input, config, reports, now)
    expect(receive({ ...signed(envelope), body: Buffer.from('{}') })).toEqual({ kind: 'rejected' })
    expect(receive(signed(envelope), 1_300_001)).toEqual({ kind: 'rejected' })
    expect(receive(signed({ ...envelope, team_id: 'TOTHER' }))).toEqual({ kind: 'ignored' })
    expect(receive(signed({ ...envelope, event: { ...event, channel: 'COTHER' } }))).toEqual({ kind: 'ignored' })
    expect(receive(signed({ ...envelope, event: { ...event, bot_id: 'BAPP' } }))).toEqual({ kind: 'ignored' })
    expect(store.listDocs('benny_report')).toHaveLength(0)
    const first = receive(signed(envelope))
    expect(first).toMatchObject({ kind: 'recorded', reportId: expect.any(String) })
    expect(receive(signed(envelope))).toEqual(first)
    const followUp = receive(signed({ ...envelope, event: { ...event, thread_ts: event.ts,
      ts: '100.000002', text: 'More context' } }))
    expect(followUp).toEqual(first)
    expect(receive(signed({ ...envelope, event: { ...event, thread_ts: event.ts, ts: '100.000002', text: 'More context' } })))
      .toEqual(first)
    expect(store.listDocs('benny_report')).toHaveLength(1)
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('persists an authenticated event through the loopback HTTP listener', async () => {
  const home = tempHome()
  const store = new Store(home)
  try {
    const config = { port: 0, signingSecret: 'fixture', appId: 'AAPP', workspace: 'TTEAM',
      channels: new Map([['CPRODUCT', { owner: 'owner', project: 'product' }]]) }
    const server = await startBennySlackListener(config, new BennyReports(store, () => true))
    try {
      const url = `http://127.0.0.1:${server.port}/benny/slack/events`
      const body = JSON.stringify({ type: 'event_callback', team_id: 'TTEAM', api_app_id: 'AAPP',
        event: { type: 'message', user: 'UREPORTER', channel: 'CPRODUCT', ts: '100.000002',
          thread_ts: '100.000001', text: 'Count differs from the list' } })
      const ts = String(Math.floor(Date.now() / 1_000))
      const signature = 'v0=' + createHmac('sha256', config.signingSecret).update(`v0:${ts}:${body}`).digest('hex')
      expect((await fetch(url, { method: 'POST', body })).status).toBe(401)
      expect((await fetch(url, { method: 'POST', body, headers: {
        'x-slack-request-timestamp': ts, 'x-slack-signature': signature,
      } })).status).toBe(200)
      expect(store.listDocs('benny_report')).toMatchObject([{
        origin: { thread: '100.000001', message: '100.000001' }, followUps: [{ message: '100.000002' }],
      }])
    } finally {
      await server.close()
    }
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
