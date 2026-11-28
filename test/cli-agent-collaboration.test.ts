import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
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

function startListener(dir: string, instanceId: string): Promise<string> {
  const child = spawn(process.execPath, args('listen', '0'), { env: env(dir, instanceId) })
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

  const report = Buffer.alloc(64 * 1024 + 17, 0xab)
  report.write('delivered artifact content')
  const artifact = {
    id: 'report-1', label: 'Research summary', mediaType: 'application/octet-stream', sizeBytes: report.length,
    sha256: createHash('sha256').update(report).digest('hex'),
  }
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

  const ticketId = 'ticket_body'
  const identifiers = ['peer', task.attemptId, '1', ticketId, artifact.id]
  function body(action: 'artifact-import' | 'artifact-read', fields = identifiers, input?: Buffer, instanceId = 'owner') {
    return spawnSync(process.execPath, args(action, ...fields), {
      env: env(dir, instanceId), input, timeout: 10_000, maxBuffer: 256 * 1024,
    })
  }
  const raw = new Store(dir)
  try {
    raw.putDoc('ticket', ticketId, { id: ticketId, assignments: [], inputs: [], channels: [] })
  } finally { raw.close() }

  const unlinked = body('artifact-import', identifiers, report)
  expect(unlinked.status).toBe(1)
  expect(String(unlinked.stderr)).toContain('Ticket link')
  await exec(process.execPath, args('attach', 'peer', task.attemptId, '1', ticketId), { env: env(dir) })
  expect(body('artifact-read').stdout).toHaveLength(0)
  expect(body('artifact-import', [...identifiers.slice(0, -1), '../outside'], report).status).toBe(1)
  expect(body('artifact-import', identifiers, report, 'other-instance').status).toBe(1)
  expect(body('artifact-import', ['another-peer', ...identifiers.slice(1)], report).status).toBe(1)
  expect(body('artifact-import', identifiers, report.subarray(0, report.length - 1)).status).toBe(1)
  expect(body('artifact-import', identifiers, Buffer.concat([report, Buffer.from([0])])).status).toBe(1)
  expect(body('artifact-import', identifiers, Buffer.alloc(report.length)).status).toBe(1)
  expect(body('artifact-read').stdout).toHaveLength(0)
  const imported = body('artifact-import', identifiers, report)
  expect(imported.status, String(imported.stderr)).toBe(0)
  expect(JSON.parse(String(imported.stdout))).toMatchObject({ status: 'stored', sizeBytes: report.length, sha256: artifact.sha256 })
  expect(String(imported.stdout) + String(imported.stderr)).not.toContain('delivered artifact content')
  expect(JSON.parse(String(body('artifact-import', identifiers, report).stdout))).toMatchObject({ status: 'duplicate' })
  const retrieved = body('artifact-read')
  expect(retrieved.status, String(retrieved.stderr)).toBe(0)
  expect(retrieved.stdout.equals(report)).toBe(true)

  const tamper = new Store(dir)
  try {
    const id = tamper.listDocIdsByPrefix('agent_artifact_body_chunk', '')[0]!
    const original = tamper.getDoc('agent_artifact_body_chunk', id)
    tamper.putDoc('agent_artifact_body_chunk', id, { bytes: Buffer.alloc(64 * 1024).toString('base64') })
    const invalid = body('artifact-read')
    expect(invalid.status).toBe(1)
    expect(invalid.stdout).toHaveLength(0)
    tamper.putDoc('agent_artifact_body_chunk', id, original)
  } finally { tamper.close() }

  expect((await send(dir, 'owner', 'submit', 'peer', {
    ...task, generation: 2, messageId: 'task-2', allowedProfiles: [profile],
  })).stdout).toContain('"status":"delivered"')
  const stale = body('artifact-read')
  expect(stale.status).toBe(1)
  expect(stale.stdout).toHaveLength(0)
  expect(String(stale.stderr)).toContain('attempt generation')
}, 45_000)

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
