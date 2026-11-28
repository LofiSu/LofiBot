import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { AGENT_CONTEXT_HTTP_PATH } from '../src/channels/agent-context-http.ts'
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

function env(dir: string, instanceId = 'owner'): NodeJS.ProcessEnv {
  return {
    ...process.env, LOFIBOT_HOME: dir, LOFIBOT_INSTANCE_ID: instanceId,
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

function startListener(dir: string, instanceId: string, ...options: string[]): Promise<string> {
  const child = spawn(process.execPath, args('listen', '0', ...options), { env: env(dir, instanceId) })
  cleanups.push(() => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) { resolve(); return }
    child.once('exit', () => resolve())
    child.kill('SIGTERM')
  }))
  return listenerUrl(child)
}

function writeJson(dir: string, name: string, value: unknown): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}

function send<Message extends { messageId: string }>(
  dir: string,
  instanceId: string,
  action: 'submit' | 'answer' | 'event',
  peer: string,
  message: Message,
) {
  const file = writeJson(dir, `${message.messageId}.json`, message)
  return exec(process.execPath, args(action, peer, file), { env: env(dir, instanceId) })
}

it('mounts cached context only with the explicit owner listener option', async () => {
  const dir = home()
  writeJson(dir, 'agent-peers.json', { peers: [{ id: 'peer', inboundSecretEnv: 'COLLAB_INBOUND' }] })
  for (const enabled of [false, true]) {
    const url = await startListener(dir, 'owner', ...(enabled ? ['--allow-cached-context'] : []))
    const response = await fetch(new URL(AGENT_CONTEXT_HTTP_PATH, url), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(response.status).toBe(enabled ? 403 : 404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await response.body?.cancel()
  }
})

it('negotiates, answers and completes over a signed loopback between owner CLI processes', async () => {
  const dir = home()
  const peerDir = home()
  const peerConfig = { id: 'peer', inboundSecretEnv: 'COLLAB_INBOUND' }
  writeJson(dir, 'agent-peers.json', { peers: [peerConfig] })
  const ownerUrl = await startListener(dir, 'owner')
  writeJson(peerDir, 'agent-peers.json', { peers: [{
    id: 'owner', url: ownerUrl, inboundSecretEnv: 'COLLAB_OUTBOUND',
    outboundSecretEnv: 'COLLAB_INBOUND', acceptTaskMessages: true,
  }] })
  const peerUrl = await startListener(peerDir, 'peer')
  writeJson(dir, 'agent-peers.json', { peers: [{
    ...peerConfig, url: peerUrl, outboundSecretEnv: 'COLLAB_OUTBOUND',
  }] })

  const peers = await exec(process.execPath, args('peers'), { env: env(dir) })
  expect(JSON.parse(peers.stdout)).toEqual([{ id: 'peer', inbound: true, outbound: true, acceptTaskMessages: false }])
  expect(peers.stdout + peers.stderr).not.toContain(TO_PEER)
  expect(peers.stdout + peers.stderr).not.toContain(FROM_PEER)
  const profile = { harness: 'codex', model: 'analysis' }
  const task = { attemptId: 'cli-task', generation: 1, messageId: 'task-1', objective: 'Research a public project' }
  const submitted = await send(dir, 'owner', 'submit', 'peer', {
    ...task, objective: `${task.objective} ${TO_PEER}`, allowedProfiles: [profile],
  })
  expect(JSON.parse(submitted.stdout)).toMatchObject({ status: 'delivered' })
  expect(submitted.stdout + submitted.stderr).not.toContain(TO_PEER)
  const base = { attemptId: task.attemptId, generation: 1 }
  const accepted = { ...base, messageId: 'accept-1', kind: 'accepted', message: 'Ready', profile }
  const malformed = { ...accepted, command: 'not an Agent event field' }
  await expect(send(peerDir, 'peer', 'event', 'owner', malformed)).rejects.toMatchObject({
    stderr: expect.stringMatching(/invalid Agent message/),
  })
  expect(JSON.parse((await send(peerDir, 'peer', 'event', 'owner', accepted)).stdout).status).toBe('delivered')
  const input = { ...base, messageId: 'input-1', kind: 'needs_input', message: 'What time range?' }
  expect(JSON.parse((await send(peerDir, 'peer', 'event', 'owner', input)).stdout).status).toBe('delivered')

  const artifact = { id: 'report-1', label: 'Research summary', mediaType: 'text/plain', sizeBytes: 24, sha256: 'a'.repeat(64) }
  const artifactEvent = { ...base, messageId: 'artifact-1', kind: 'artifact', artifact }
  await expect(send(peerDir, 'peer', 'event', 'owner', {
    ...artifactEvent, artifact: { ...artifact, url: 'https://example.invalid/report' },
  })).rejects.toMatchObject({ stderr: expect.stringMatching(/invalid Agent/) })
  expect(JSON.parse((await send(peerDir, 'peer', 'event', 'owner', artifactEvent)).stdout).status).toBe('delivered')

  const answer = { ...base, messageId: 'answer-1', inReplyTo: 'input-1', message: 'Use 2025' }
  expect(JSON.parse((await send(dir, 'owner', 'answer', 'peer', answer)).stdout).status).toBe('delivered')
  const completed = { ...base, messageId: 'complete-1', kind: 'completed', message: `Summary ready ${FROM_PEER}` }
  const reported = await send(peerDir, 'peer', 'event', 'owner', completed)
  expect(JSON.parse(reported.stdout).status).toBe('delivered')
  expect(reported.stdout + reported.stderr).not.toContain(FROM_PEER)

  for (const [directory, instanceId] of [[dir, 'owner'], [peerDir, 'peer']] as const) {
    const listed = await exec(process.execPath, args('list'), {
      env: { ...env(directory, instanceId), COLLAB_OUTBOUND: '', COLLAB_INBOUND: '' },
    })
    expect(JSON.parse(listed.stdout)).toMatchObject([{
      objective: `${task.objective} [redacted]`, lastAnswer: answer,
      selectedProfile: { ...profile, assurance: 'peer_declared' },
      artifacts: [{
        generation: 1, messageId: artifactEvent.messageId, artifact, profile,
        assurance: instanceId === 'owner' ? 'peer_declared' : 'local_declared',
      }],
      lastEvent: { ...completed, message: 'Summary ready [redacted]' },
    }])
    const store = Store.openReadOnly(directory)
    try {
      expect(store.listDocs('ticket')).toEqual([])
      expect(store.listDocs('trigger')).toEqual([])
    } finally { store.close() }
  }
}, 30_000)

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
