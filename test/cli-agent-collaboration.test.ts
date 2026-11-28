import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { AgentCollaboration } from '../src/channels/agent-collaboration.ts'
import { A2ARouter } from '../src/channels/a2a.ts'
import { Store } from '../src/store/sqlite.ts'

const exec = promisify(execFile)
const cleanups: Array<() => void | Promise<void>> = []
const TO_PEER = 'cli-test-outbound-key-0000000000001'
const FROM_PEER = 'cli-test-inbound-key-00000000000001'

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function home(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-agent-cli-'))
  cleanups.push(() => fs.rmSync(dir, { force: true, recursive: true }))
  return dir
}

function args(...parts: string[]): string[] {
  return ['--import', 'tsx', 'src/cli/main.ts', 'agents', ...parts]
}

function env(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env, LOFIBOT_HOME: dir, LOFIBOT_INSTANCE_ID: 'owner',
    COLLAB_OUTBOUND: TO_PEER, COLLAB_INBOUND: FROM_PEER, NODE_NO_WARNINGS: '1',
  }
}

function listenerUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('CLI listener startup timed out')), 5_000)
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      const match = /http:\/\/127\.0\.0\.1:\d+\/a2a/.exec(output)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`CLI listener exited with ${code}`))
    })
  })
}

it('uses explicit env references to send, answer and inspect over signed loopback', async () => {
  const dir = home()
  const peerStore = new Store(home())
  cleanups.push(() => peerStore.close())
  let peer: AgentCollaboration | undefined
  const server = createServer((request, response) => {
    if (peer) void peer.handler(request, response)
    else response.writeHead(503).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanups.push(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test address')
  fs.writeFileSync(path.join(dir, 'agent-peers.json'), JSON.stringify({ peers: [{
    id: 'peer', url: `http://127.0.0.1:${address.port}/a2a`,
    inboundSecretEnv: 'COLLAB_INBOUND', outboundSecretEnv: 'COLLAB_OUTBOUND',
  }] }))

  const peers = await exec(process.execPath, args('peers'), { env: env(dir) })
  expect(JSON.parse(peers.stdout)).toEqual([{ id: 'peer', inbound: true, outbound: true, acceptTaskMessages: false }])
  expect(peers.stdout + peers.stderr).not.toContain(TO_PEER)
  expect(peers.stdout + peers.stderr).not.toContain(FROM_PEER)
  const listen = spawn(process.execPath, args('listen', '0'), { env: env(dir) })
  cleanups.push(() => new Promise<void>(resolve => {
    if (listen.exitCode !== null || listen.signalCode !== null) { resolve(); return }
    listen.once('exit', () => resolve())
    listen.kill('SIGTERM')
  }))
  const url = await listenerUrl(listen)
  peer = new AgentCollaboration(peerStore, 'peer', new A2ARouter(), [{
    id: 'owner', url, inboundSecret: TO_PEER, outboundSecret: FROM_PEER, acceptTaskMessages: true,
  }], text => text)

  const task = { attemptId: 'cli-task', generation: 1, messageId: 'task-1', objective: 'Research a public project' }
  const taskFile = path.join(dir, 'task.json')
  fs.writeFileSync(taskFile, JSON.stringify({ ...task, objective: `${task.objective} ${TO_PEER}` }))
  const submitted = await exec(process.execPath, args('submit', 'peer', taskFile), { env: env(dir) })
  expect(JSON.parse(submitted.stdout)).toMatchObject({ status: 'delivered' })
  expect(submitted.stdout + submitted.stderr).not.toContain(TO_PEER)
  expect(peer.listAttempts()).toMatchObject([{ objective: `${task.objective} [redacted]` }])
  const input = { attemptId: task.attemptId, generation: 1, messageId: 'input-1', kind: 'needs_input' as const, message: 'What time range?' }
  expect((await peer.sendEvent('owner', input)).status).toBe('delivered')

  const answer = { attemptId: task.attemptId, generation: 1, messageId: 'answer-1', inReplyTo: 'input-1', message: 'Use 2025' }
  const answerFile = path.join(dir, 'answer.json')
  fs.writeFileSync(answerFile, JSON.stringify(answer))
  const answered = await exec(process.execPath, args('answer', 'peer', answerFile), { env: env(dir) })
  expect(JSON.parse(answered.stdout)).toMatchObject({ status: 'delivered' })
  expect(peer.listAttempts()).toMatchObject([{ lastAnswer: answer }])
  const listed = await exec(process.execPath, args('list'), { env: { ...env(dir), COLLAB_OUTBOUND: '', COLLAB_INBOUND: '' } })
  expect(JSON.parse(listed.stdout)).toMatchObject([{ lastEvent: input, lastAnswer: answer }])
  const store = Store.openReadOnly(dir)
  try { expect(store.listDocs('ticket')).toEqual([]) } finally { store.close() }
}, 15_000)

it('preserves local agents and fails closed for unsafe peer config', async () => {
  const dir = home()
  fs.writeFileSync(path.join(dir, 'local-agents.json'), JSON.stringify([{ id: 'local-cli', command: 'codex' }]))
  const legacy = await exec(process.execPath, args('--json'), { env: env(dir) })
  expect(JSON.parse(legacy.stdout)).toMatchObject([{ id: 'local-cli' }])
  fs.writeFileSync(path.join(dir, 'agent-peers.json'), JSON.stringify({ peers: [{
    id: 'peer', url: 'http://127.0.0.1:9000/a2a', outboundSecret: TO_PEER,
  }] }))
  await expect(exec(process.execPath, args('peers'), { env: env(dir) })).rejects.toMatchObject({
    stderr: expect.stringMatching(/invalid Agent peer configuration/),
  })
  fs.writeFileSync(path.join(dir, 'agent-peers.json'), JSON.stringify({ peers: [{
    id: 'peer', url: 'http://0.0.0.0:9000/a2a', outboundSecretEnv: 'COLLAB_OUTBOUND',
  }] }))
  await expect(exec(process.execPath, args('peers'), { env: env(dir) })).rejects.toMatchObject({
    stderr: expect.stringMatching(/invalid Agent peer configuration/),
  })
}, 10_000)
