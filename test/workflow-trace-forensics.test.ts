import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, expect, it } from 'vitest'
import { inspectCpuProfiles } from '../src/env/workflow-trace-forensics.ts'

const directories: string[] = []
function fixture() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lofi-trace-'))
  directories.push(folder)
  return folder
}
afterEach(() => directories.splice(0).forEach(folder => fs.rmSync(folder, { recursive: true, force: true })))

function profile(deltas = [5, 20, 7]) {
  return {
    startTime: 100, endTime: 200,
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2] },
      { id: 2, callFrame: { functionName: 'compute', url: 'file:///code/app.js', lineNumber: 3 }, children: [3] },
      { id: 3, callFrame: { functionName: 'hidden', url: 'https://user:secret@example.test/app.js?q=secret', lineNumber: 5 } },
    ],
    samples: [2, 3, 2], timeDeltas: deltas,
  }
}

function write(folder: string, name: string, content: unknown): string {
  const file = path.join(folder, name + '.cpuprofile')
  fs.writeFileSync(file, JSON.stringify(content))
  return file
}

it('maps self time and inclusive paths, withholds remote URLs, and labels unpaired evidence', () => {
  const result = inspectCpuProfiles(write(fixture(), 'single', profile()))
  expect(result).toMatchObject({ kind: 'unpaired', profile: {
    elapsedUs: 100, sampledUs: 32, unattributedUs: 68,
    hotSelf: [
      { frame: { symbol: 'hidden' }, selfUs: 20 },
      { frame: { symbol: 'compute', file: '/code/app.js', line: 4 }, selfUs: 12 },
    ],
    hotPaths: [
      { frames: [{ symbol: 'compute' }], inclusiveUs: 32 },
      { frames: [{ symbol: 'compute' }, { symbol: 'hidden' }], inclusiveUs: 20 },
    ],
  } })
  expect(JSON.stringify(result)).not.toMatch(/secret|example.test/)
})

it('compares matching source locations and reports exact self duration and share changes', () => {
  const dir = fixture()
  const result = inspectCpuProfiles(write(dir, 'old', profile()), write(dir, 'new', profile([10, 10, 12])))
  expect(result).toMatchObject({ kind: 'paired', changes: [
    { frame: { symbol: 'compute', line: 4 }, beforeSelfUs: 12, afterSelfUs: 22, deltaSelfUs: 10, deltaShare: 0.3125 },
  ] })
})

it.each([
  ['zero samples', { ...profile([]), samples: [] }],
  ['all-zero deltas', profile([0, 0, 0])],
])('leaves comparison shares unavailable for %s', (_case, empty) => {
  const dir = fixture()
  const noTiming = write(dir, 'empty', empty)
  const withTiming = write(dir, 'captured', profile())
  for (const [before, after] of [[noTiming, withTiming], [withTiming, noTiming]] as const) {
    const result = inspectCpuProfiles(before, after)
    expect(result).toMatchObject({ kind: 'paired', changes: [
      { frame: { symbol: 'compute' }, deltaShare: null },
    ] })
  }
})

it('rejects inconsistent graphs, unknown samples, invalid deltas and symlinks', () => {
  const dir = fixture()
  const cycle = profile()
  cycle.nodes[2]!.children = [1]
  for (const invalid of [cycle, { ...profile(), samples: [2, 4, 2] }, profile([3, -2, 10]), profile([5])]) {
    expect(() => inspectCpuProfiles(write(dir, 'bad', invalid))).toThrow('invalid CPU profile')
  }
  const actual = write(dir, 'real', profile())
  const link = path.join(dir, 'symlink.cpuprofile')
  fs.symlinkSync(actual, link)
  expect(() => inspectCpuProfiles(link)).toThrow('regular CPU profile')
  const oversized = path.join(dir, 'oversized.cpuprofile')
  fs.closeSync(fs.openSync(oversized, 'w'))
  fs.truncateSync(oversized, 9 * 1024 * 1024)
  expect(() => inspectCpuProfiles(oversized)).toThrow('byte limit')
})

it('reads a Node CPU profile through the owner CLI without opening runtime state', () => {
  const dir = fixture()
  const capture = spawnSync(process.execPath, ['--cpu-prof', '--cpu-prof-dir', dir, '--cpu-prof-name', 'node.cpuprofile',
    '-e', 'const end = Date.now() + 20; while (Date.now() < end) Math.sqrt(10)'], { encoding: 'utf8', timeout: 5000 })
  expect(capture.status, capture.stderr).toBe(0)
  const home = path.join(dir, 'unused-home')
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', 'workflow', 'trace-forensics', path.join(dir, 'node.cpuprofile')], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, LOFIBOT_HOME: home, TSX_DISABLE_CACHE: '1' },
  })
  expect(cli.status, cli.stderr).toBe(0)
  expect(JSON.parse(cli.stdout)).toMatchObject({ kind: 'unpaired', profile: { sampledUs: expect.any(Number) } })
  expect(fs.existsSync(path.join(home, 'lofibot.db'))).toBe(false)
}, 15000)
