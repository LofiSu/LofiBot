import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeishuClient, FeishuSource, parseFeishuWebhook, type FeishuMessage } from '../src/channels/feishu.ts'
import { parseFeishuApprovalCommand } from '../src/channels/feishu-approval-command.ts'
import { loadFeishuApprovalPolicy, mintFeishuApprovalChallenge } from '../src/core/feishu-approval-challenge.ts'
import { runFeishuLoop } from '../src/cli/feishu.ts'
import type { Runtime } from '../src/runtime.ts'
import type { Ticket } from '../src/shared/types.ts'
import { freshRuntime, shutdown, tempHome } from './fixtures.ts'

const owner = { appId: 'cli_app', tenantKey: 'tenant', senderIdType: 'open_id', senderId: 'ou_owner', chatId: 'oc_owner' }
const config = { appId: owner.appId, appSecret: 'offline-fixture', baseUrl: 'https://open.feishu.cn', chatId: owner.chatId }
const ticketId = 'ticket_original'
let home: string
let runtime: Runtime
let command: string
let approvalId: string
let providerItems: FeishuMessage[]
let mode: string
let calls: string[]
let source: FeishuSource
let client: FeishuClient
let failChatLookup: number

function writePolicy(epoch = 'first'): void {
  fs.writeFileSync(path.join(home, 'feishu-approvals.json'), JSON.stringify({ version: 1, enabled: true, epoch, ...owner }))
}

function message(text = command, patch: Partial<FeishuMessage> = {}): FeishuMessage {
  return {
    message_id: 'om_test', chat_id: owner.chatId, chat_type: 'p2p', msg_type: 'text',
    create_time: String(Date.now()), body: { content: JSON.stringify({ text }) },
    sender: { id: owner.senderId, tenant_key: owner.tenantKey, id_type: 'open_id', sender_type: 'user' },
    ...patch,
  }
}

function startSource(): FeishuSource {
  client = new FeishuClient(config, async (url, request) => {
    expect(new URL(url).origin).toBe(config.baseUrl)
    expect(request?.redirect).toBe('error')
    const pathname = new URL(url).pathname
    calls.push(pathname)
    if (pathname.includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'tenant-fixture', expire: 3600 })
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer tenant-fixture')
    if (pathname.endsWith('/messages')) return Response.json({ code: 0, data: { items: providerItems } })
    if (pathname.endsWith('/chats/oc_owner')) {
      if (calls.filter(call => call === pathname).length === failChatLookup) {
        return Response.json({ code: 999, msg: 'temporary failure' }, { status: 503 })
      }
      return Response.json({ code: 0, data: { chat_mode: mode } })
    }
    throw new Error('Unexpected provider request')
  })
  return new FeishuSource(client, owner.chatId, { config, onApproval: (input, witness) => runtime.decideFeishuApproval(input, witness) })
}

function approvalStatus(): string | undefined {
  return runtime.store.getDoc<Ticket>('ticket', ticketId)?.collab?.approvals?.find(item => item.id === approvalId)?.status
}

beforeEach(() => {
  home = tempHome()
  vi.stubEnv('FEISHU_APP_ID', config.appId)
  vi.stubEnv('FEISHU_APP_SECRET', config.appSecret)
  vi.stubEnv('FEISHU_CHAT_ID', config.chatId)
  vi.stubEnv('FEISHU_BASE_URL', config.baseUrl)
  vi.stubEnv('LOFIBOT_INSTANCE_ID', 'local')
  writePolicy()
  runtime = freshRuntime({ home })
  const at = new Date().toISOString()
  const ticket: Ticket = {
    id: ticketId, title: 'Reviewed action', brief: 'Send a proposal',
    mandate: { strength: 'explicit', policyVersion: 'policy-v1', scope: 'Send proposals', actor: { source: 'cli', id: 'owner' }, basis: 'addressed' },
    threadKeys: ['cli:local'], channels: [{ source: 'cli', thread: 'local' }], inputs: [],
    assignments: [{ id: 'asg_1', state: 'running', speculative: false, startedAt: at }],
    speculative: false, originTriggerId: 'trg_original', createdAt: at,
  }
  runtime.store.putDoc('ticket', ticket.id, ticket)
  const { approval } = runtime.engine.requestApproval(ticket.id, { action: 'Send the reviewed proposal' })
  approvalId = approval.id
  const policy = loadFeishuApprovalPolicy(home)
  if (!policy) throw new Error('missing test policy')
  const { token } = mintFeishuApprovalChallenge(runtime.store, policy, { ticketId, approvalId, actionId: approval.actionId })
  command = `/lofibot approval approve ${ticketId} ${approvalId} ${approval.actionId} ${token}`
  mode = 'p2p'
  failChatLookup = 0
  calls = []
  providerItems = []
  source = startSource()
})

afterEach(async () => {
  await shutdown(runtime)
  fs.rmSync(home, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

it('redeems a provider-authenticated direct owner command through the original Ticket resume event', async () => {
  const resume = vi.spyOn(runtime.harness, 'resume').mockResolvedValue(undefined)
  providerItems = [message(), message('ordinary message', { message_id: 'om_ordinary' })]
  expect((await source.pull()).map(trigger => trigger.text)).toEqual(['ordinary message'])
  expect(approvalStatus()).toBe('approved')
  expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ticketId, threadKeys: ['cli:local'] }))
  expect(calls.filter(call => call.includes('/chats/'))).toHaveLength(2)
  expect(runtime.store.listDocs('feishu_approval_challenge')).toHaveLength(0)
  await source.pull()
  expect(resume).toHaveBeenCalledTimes(1)
})

it('strips malformed, unauthenticated, changed-chat and rotated commands before generic ingress', async () => {
  providerItems = [message(command, { sender: { ...message().sender, id: 'ou_other' } }), message('/lofibot approval malformed')]
  expect(await source.pull()).toEqual([])
  expect(approvalStatus()).toBe('pending')
  providerItems = [message(command, { sender: { ...message().sender, id_type: 'user_id' } })]
  expect(await source.pull()).toEqual([])
  expect(approvalStatus()).toBe('pending')
  mode = 'group'
  providerItems = [message()]
  expect(await source.pull()).toEqual([])
  expect(approvalStatus()).toBe('pending')
  mode = 'p2p'
  vi.stubEnv('FEISHU_APP_SECRET', 'rotated')
  expect(await source.pull()).toEqual([])
  expect(approvalStatus()).toBe('pending')
  vi.stubEnv('FEISHU_APP_SECRET', config.appSecret)
  writePolicy('new-epoch')
  expect(await source.pull()).toEqual([])
  expect(approvalStatus()).toBe('pending')
})

it('keeps a command retryable when the durable approval Inbox write fails', async () => {
  const resume = vi.spyOn(runtime.harness, 'resume').mockResolvedValue(undefined)
  const append = vi.spyOn(runtime.store, 'appendInboxEvent').mockImplementationOnce(() => { throw new Error('injected') })
  providerItems = [message()]
  await expect(source.pull()).rejects.toThrow('Feishu approval transaction failed.')
  expect(approvalStatus()).toBe('pending')
  expect(runtime.store.listDocs('feishu_approval_challenge')).toHaveLength(1)
  expect(resume).not.toHaveBeenCalled()
  await source.pull()
  expect(append).toHaveBeenCalledTimes(2)
  expect(approvalStatus()).toBe('approved')
  expect(resume).toHaveBeenCalledTimes(1)
})

it('rejects a synthetic witness and keeps webhook commands out of generic Trigger handling', async () => {
  const parsed = parseFeishuApprovalCommand(command)
  if (!parsed) throw new Error('missing command fixture')
  await runtime.decideFeishuApproval(parsed, { ...owner, senderIdType: 'open_id' })
  const event = { header: { event_type: 'im.message.receive_v1' }, event: { message: message() } }
  expect(parseFeishuWebhook(event, config)).toEqual({ ignored: 'reserved-approval-command' })
  expect(approvalStatus()).toBe('pending')
})

it('retries the original command after a transient fresh chat verification error', async () => {
  const resume = vi.spyOn(runtime.harness, 'resume').mockResolvedValue(undefined)
  failChatLookup = 2
  providerItems = [message()]
  const initialCursor = source.cursorMs
  const poll = () => runFeishuLoop({
    runtime, client, chatId: owner.chatId, createSource: () => source, once: true,
    outboxAdapters: [],
  })
  await poll()
  expect(source.cursorMs).toBe(initialCursor)
  expect(runtime.store.getDoc('feishu_cursor', 'cursor')).toBeUndefined()
  expect(approvalStatus()).toBe('pending')
  expect(resume).not.toHaveBeenCalled()
  await poll()
  expect(approvalStatus()).toBe('approved')
  expect(source.cursorMs).toBeGreaterThan(initialCursor)
  expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ticketId }))
})
