import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it } from 'vitest'
import { captureWorkflowRuntimeProfile, validateCapturedRuntimeProfile } from '../src/env/workflow-runtime-profile.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const wrapper = process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
const probe = process.platform === 'darwin'
  ? ['-p', '(version 1) (allow default)', '/usr/bin/true']
  : ['--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--', '/usr/bin/true']
const supported = (process.platform === 'darwin' || process.platform === 'linux')
  && spawnSync(wrapper, probe, { stdio: 'ignore', timeout: 3000 }).status === 0

function fixture(body: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-runtime-profile-'))
  roots.push(root)
  const script = path.join(root, 'work.cjs')
  const output = path.join(root, 'work.cpuprofile')
  fs.writeFileSync(script, body)
  return { root, script, output }
}

it('rejects paths and limits that do not explicitly specify a capture', async () => {
  await expect(captureWorkflowRuntimeProfile({ script: 'relative.cjs', output: '/tmp/a.cpuprofile' }))
    .rejects.toThrow('absolute')
  const input = fixture('')
  await expect(captureWorkflowRuntimeProfile({ ...input, timeoutMs: 0 })).rejects.toThrow('timeout')
})

it('rejects malformed JSON and empty or structurally invalid V8 samples', () => {
  for (const profile of ['not JSON', '{}', '{"startTime":1,"endTime":2,"nodes":[],"samples":[],"timeDeltas":[]}']) {
    expect(() => validateCapturedRuntimeProfile(Buffer.from(profile))).toThrow('V8 CPU profile')
  }
})

it('rejects captures that the analyzer cannot consume', () => {
  const frame = { functionName: 'ownerHot', url: '/fixture/main.cjs', lineNumber: 1 }
  const good = { startTime: 0, endTime: 10, nodes: [{ id: 1, callFrame: frame }], samples: [1], timeDeltas: [10] }
  expect(validateCapturedRuntimeProfile(Buffer.from(JSON.stringify(good)))).toEqual(good)
  for (const malformed of [
    { ...good, timeDeltas: [11] },
    { ...good, startTime: 0.5 },
    { ...good, nodes: [{ id: 1, callFrame: frame, children: [1] }] },
    { ...good, nodes: [{ id: 1, callFrame: { functionName: 'ownerHot', url: '/fixture/main.cjs' } }] },
  ]) {
    expect(() => validateCapturedRuntimeProfile(Buffer.from(JSON.stringify(malformed)))).toThrow('V8 CPU profile')
  }
})

it.skipIf(!supported)('captures CPU samples and binds both profile and script to digests', async () => {
  const input = fixture(`
    function sampledHotFunction() {
      const until = Date.now() + 150;
      let result = 0;
      while (Date.now() < until) result += Math.sin(result);
      return result;
    }
    sampledHotFunction();
  `)
  const result = await captureWorkflowRuntimeProfile(input)
  const profile = fs.readFileSync(input.output)
  const parsed = JSON.parse(profile.toString('utf8'))
  expect(parsed.samples.length).toBeGreaterThan(0)
  const inspected = spawnSync(process.execPath, [
    '--import', 'tsx', 'src/cli/main.ts', 'workflow', 'trace-forensics', input.output,
  ], {
    env: { PATH: process.env.PATH, HOME: input.root, TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: '1', NODE_NO_WARNINGS: '1' },
    encoding: 'utf8', timeout: 8_000,
  })
  expect(inspected.status, inspected.stderr).toBe(0)
  expect(JSON.parse(inspected.stdout)).toMatchObject({
    kind: 'unpaired',
    profile: { hotSelf: expect.arrayContaining([expect.objectContaining({
      frame: { symbol: 'sampledHotFunction', file: fs.realpathSync(input.script), line: 2 },
      selfUs: expect.any(Number),
    })]) },
  })
  const hot = parsed.nodes.find((node: { callFrame: { functionName: string } }) =>
    node.callFrame.functionName === 'sampledHotFunction')
  expect(hot).toBeDefined()
  const url = hot.callFrame.url as string
  expect(url.startsWith('file:') ? fileURLToPath(url) : url).toBe(fs.realpathSync(input.script))
  expect(parsed.nodes.some((node: { callFrame: { url: string } }) =>
    node.callFrame.url.startsWith('node:'))).toBe(true)
  expect(result).toMatchObject({
    output: input.output, bytes: profile.length,
    sha256: createHash('sha256').update(profile).digest('hex'),
    scriptSha256: createHash('sha256').update(fs.readFileSync(input.script)).digest('hex'),
  })
  expect(fs.readdirSync(input.root).sort()).toEqual(['work.cjs', 'work.cpuprofile'])
}, 12_000)

it.skipIf(!supported)('rejects source changes during capture instead of citing different bytes', async () => {
  const input = fixture('setTimeout(() => {}, 300)')
  const result = captureWorkflowRuntimeProfile(input)
  const assertion = expect(result).rejects.toThrow('runtime script changed during capture')
  await delay(75)
  fs.writeFileSync(input.script, 'process.exit(0)')
  await assertion
  expect(fs.existsSync(input.output)).toBe(false)
})

it.skipIf(!supported)('rejects timeout, excessive profile size and failed script without an output file', async () => {
  for (const item of [
    { body: 'setInterval(() => {}, 1000)', timeoutMs: 500, error: /timed out/ },
    { body: 'console.log("done")', maxProfileBytes: 1, error: /size/ },
    { body: 'process.exit(7)', error: /exit 7/ },
  ]) {
    const input = fixture(item.body)
    await expect(captureWorkflowRuntimeProfile({ ...input, ...item })).rejects.toThrow(item.error)
    expect(fs.existsSync(input.output)).toBe(false)
  }
})

it.skipIf(!supported)('never replaces an existing artifact', async () => {
  const input = fixture('process.exit(0)')
  fs.writeFileSync(input.output, 'existing')
  await expect(captureWorkflowRuntimeProfile(input)).rejects.toThrow(/EEXIST/)
  expect(fs.readFileSync(input.output, 'utf8')).toBe('existing')
  expect(fs.readdirSync(input.root).sort()).toEqual(['work.cjs', 'work.cpuprofile'])
})

it.skipIf(!supported)('rejects a destination beneath an unsafe writable ancestor', async () => {
  const input = fixture('process.exit(0)')
  const unsafe = path.join(input.root, 'unsafe')
  const destination = path.join(unsafe, 'destination')
  fs.mkdirSync(unsafe)
  fs.chmodSync(unsafe, 0o770)
  fs.mkdirSync(destination, { mode: 0o700 })
  await expect(captureWorkflowRuntimeProfile({ ...input, output: path.join(destination, 'out.cpuprofile') }))
    .rejects.toThrow('unsafe ancestor')
  expect(fs.readdirSync(destination)).toEqual([])
})

it.skipIf(!supported)('runs via the CLI and reports only the intended artifact metadata', () => {
  const input = fixture('placeholder')
  fs.writeFileSync(input.script, `
    const fs = require('node:fs');
    if (process.env.LOFIBOT_RUNTIME_TEST_SECRET) process.exit(10);
    const descendant = require('node:child_process').spawnSync('/usr/bin/true');
    if (process.platform === 'darwin' && descendant.status === 0) process.exit(12);
    fs.writeFileSync('private-scratch.txt', 'temporary');
    try {
      fs.writeFileSync(${JSON.stringify(path.join(input.root, 'outside-scratch.txt'))}, 'unexpected');
      process.exit(11);
    } catch {}
  `)
  const child = spawnSync(process.execPath, [
    '--import', 'tsx', 'src/cli/main.ts', 'workflow', 'runtime-forensics',
    input.script, input.output, '--timeout-ms', '3000',
  ], {
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: input.root,
      LOFIBOT_RUNTIME_TEST_SECRET: 'fixture-sentinel', NODE_NO_WARNINGS: '1',
    },
    cwd: process.cwd(), encoding: 'utf8', timeout: 6000,
  })
  expect(child.status, child.stderr).toBe(0)
  expect(child.stderr).toBe('')
  expect(JSON.parse(child.stdout)).toMatchObject({ output: input.output, format: 'v8-cpu-profile' })
  expect(fs.readdirSync(input.root).sort()).toEqual(['work.cjs', 'work.cpuprofile'])
}, 8000)
