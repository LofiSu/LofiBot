import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createNativeClient, type NativeClient } from '../src/client/native.ts'
import { ClientState } from '../src/client/state.ts'
import { Store } from '../src/store/sqlite.ts'

const fixtures: { home: string; native: NativeClient; store: Store }[] = []
afterEach(async () => {
  for (const { home, native, store } of fixtures.splice(0)) { await native.close(); store.close(); rmSync(home, { recursive: true, force: true }) }
})
// Executable fixture exercises real pipes/processes; no Rust toolchain required.
const stub = `
import fs from 'node:fs';
import readline from 'node:readline';
const root=process.argv[3];
fs.writeFileSync(root+'/.worker-pid',String(process.pid));
let output=[],page=0;
for await (const line of readline.createInterface({input:process.stdin})) {
 if(Buffer.byteLength(line)>131072) process.exit(2);
 const q=JSON.parse(line); let result={};
 if(q.op==='validate_project') result={validated:true,git_inspection:true};
 if(q.op==='git_status') result={changes:[{path:'file.txt',staged:null,unstaged:77,untracked:false}],filters_disabled:true};
 else if(q.op==='files'||q.op==='files_next') result={entries:[{name:'file'+(page++)+'.txt',kind:'file'}],has_more:page<2};
 else if(q.op==='preview') result={kind:'text',text:JSON.stringify({root,args:process.argv.slice(2),secret:process.env.LOFIBOT_TEST_SECRET??null,pid:process.pid})};
 else if(q.op==='git_diff') result={bytes:[112,97,116,99,104]};
 else if(q.op==='terminal_input') output.push(...q.bytes);
 else if(q.op==='terminal_poll') result={type:'output',bytes:output.splice(0,16384)};
 process.stdout.write(JSON.stringify({version:1,ok:true,result})+'\\n');
}
`
function fixture(source = stub, options: { requestTimeoutMs?: number; maxResponseBytes?: number; terminalIdleMs?: number } = {}) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'client-native-')))
  const root = path.join(home, 'project'); mkdirSync(root)
  const executable = path.join(home, 'worker.mjs')
  writeFileSync(executable, '#!' + process.execPath + '\n' + source); chmodSync(executable, 0o700)
  const store = new Store(path.join(home, 'profile'))
  const state = new ClientState(store)
  const project = state.registerValidatedProjectRoot(root)
  const native = createNativeClient({ executable, store, ...options })
  fixtures.push({ home, store, native })
  return { home, root, executable, store, state, project, native }
}
function linuxProcessDetails(stat: string): string {
  // comm is parenthesized and may itself contain spaces or ')' characters.
  const end = stat.lastIndexOf(') ')
  const [state, ppid, pgid] = end < 0 ? [] : stat.slice(end + 2).trim().split(/\s+/)
  return state && /^[A-Zt]$/.test(state) && /^\d+$/.test(ppid ?? '') && /^\d+$/.test(pgid ?? '') ? `${state} ppid=${ppid} pgid=${pgid}` : 'unknown'
}
function processStatus(pid: number): { running: boolean; detail: string } {
  try { process.kill(pid, 0) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? { running: false, detail: 'absent' } : { running: true, detail: 'unknown (signal probe failed)' }
  }
  try {
    const detail = process.platform === 'linux'
      ? linuxProcessDetails(readFileSync(`/proc/${pid}/stat`, 'utf8'))
      : execFileSync('/bin/ps', ['-o', 'stat=,ppid=,pgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    // Zombies have exited; only their parent's wait/reap is outstanding. All
    // other states, including sleeping/stopped or unreadable, remain a leak.
    return { running: !/^Z/.test(detail), detail: detail || 'unknown' }
  } catch {
    // It may have exited between probes. Never interpret permission/query
    // failures as successful cleanup of a potentially still-running process.
    try { process.kill(pid, 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { running: false, detail: 'absent' }
    }
    return { running: true, detail: 'unknown (state query failed)' }
  }
}
function alive(pid: number): boolean { return processStatus(pid).running }


test('Linux process status parses parenthesized names and preserves non-zombie states', () => {
  for (const state of ['Z', 'R', 'S', 'T', 't', 'D', 'I']) {
    expect(linuxProcessDetails(`123 (fixture ) with spaces) ${state} 1 123 123 0 0`)).toBe(`${state} ppid=1 pgid=123`)
  }
  expect(linuxProcessDetails('unreadable')).toBe('unknown')
})

test('process liveness distinguishes an unreaped zombie from a running child', async () => {
  // Keep the parent alive so init timing cannot erase the zombie fixture.
  const parent = spawn('/usr/bin/python3', ['-c', `import os
pid = os.fork()
if pid == 0:
    os._exit(0)
print(pid, flush=True)
input()
os.waitpid(pid, 0)
`], { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise<void>((resolve, reject) => { parent.once('close', code => code === 0 ? resolve() : reject(new Error('Zombie fixture failed'))); parent.once('error', reject) })
  try {
    const pid = await new Promise<number>((resolve, reject) => { parent.stdout.once('data', chunk => resolve(Number(String(chunk).trim()))); parent.once('error', reject) })
    let state = ''
    for (let attempt = 0; attempt < 100; attempt++) {
      state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
      if (state.startsWith('Z')) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(state).toMatch(/^Z/)
    expect(() => process.kill(pid, 0)).not.toThrow()
    expect(alive(pid)).toBe(false)
    expect(alive(parent.pid!)).toBe(true)
    expect(alive(process.pid)).toBe(true)
  } finally { parent.stdin.end('reap\n'); await closed }
})

test('fixed root, clean environment, byte output and durable project authority', async () => {
  const fixtureData = fixture()
  const { native, root, project } = fixtureData
  process.env.LOFIBOT_TEST_SECRET = 'never-forward-this-secret'
  try {
    expect(await native.validateRoot(root)).toBe(root)
    const preview = JSON.parse((await native.preview(project.id, 'file.txt')).text)
    expect(preview).toMatchObject({ root, args: ['--native-worker', root], secret: null })
    expect(await native.gitStatus(project.id)).toEqual({ text: ' M file.txt' })
    expect(await native.gitDiff(project.id, 'file.txt')).toEqual({ text: 'patch' })
    for (const file of ['../outside', '/etc/passwd', '.git/config', 'a/../../outside', 'a\\..\\outside']) {
      await expect(native.preview(project.id, file)).rejects.toThrow('project-relative')
    }
    await expect(native.preview('../id', 'file.txt')).rejects.toThrow('identifier')
    await expect(native.preview('unknown', 'file.txt')).rejects.toThrow('Unknown project')
  } finally { delete process.env.LOFIBOT_TEST_SECRET }
})

test('opaque directory cursors remain scoped to their project and path and cannot replay', async () => {
  const { native, root, project, state } = fixture()
  const first = await native.files(project.id)
  expect(first.files).toEqual([{ path: 'file0.txt', name: 'file0.txt', type: 'file' }])
  expect(first.nextCursor).toBeTruthy()
  const otherRoot = path.join(root, 'other'); mkdirSync(otherRoot)
  const other = state.registerValidatedProjectRoot(otherRoot)
  await expect(native.files(other.id, '', first.nextCursor)).rejects.toThrow('cursor')
  await expect(native.files(project.id, 'other', first.nextCursor)).rejects.toThrow('cursor')
  expect((await native.files(project.id, '', first.nextCursor)).files[0].name).toBe('file1.txt')
  await expect(native.files(project.id, '', first.nextCursor)).rejects.toThrow('cursor')
})

test('pending imports never spawn workers until explicit validated promotion', async () => {
  const { native, project, root, state, store } = fixture()
  store.putDoc('client_project_v1', project.id, { ...project, enabled: false, validation: 'pending' })
  await expect(native.preview(project.id, 'file.txt')).rejects.toThrow('explicit validation')
  await expect(native.terminalOpen(project.id)).rejects.toThrow('explicit validation')
  expect(existsSync(path.join(root, '.worker-pid'))).toBe(false)
  state.registerValidatedProjectRoot(await native.validateRoot(root))
  expect((await native.preview(project.id, 'file.txt')).text).toContain(root)
})

test('terminal tabs are independent, retain raw bytes and close individually', async () => {
  const { native, project, root, store } = fixture()
  const first = await native.terminalOpen(project.id)
  const firstPid = Number(readFileSync(path.join(root, '.worker-pid')))
  const second = await native.terminalOpen(project.id, 30, 100)
  const secondPid = Number(readFileSync(path.join(root, '.worker-pid')))
  expect(firstPid).not.toBe(secondPid)
  await native.terminalInput(first.sessionId, [0, 27, 91, 65, 255])
  await Promise.all([native.terminalResize(first.sessionId, 40, 120), native.terminalInput(second.sessionId, [66])])
  expect(await native.terminalPoll(first.sessionId)).toEqual({ type: 'output', bytes: [0, 27, 91, 65, 255] })
  expect(await native.terminalPoll(second.sessionId)).toEqual({ type: 'output', bytes: [66] })
  const bulk = Array(64 * 1024).fill(255)
  await native.terminalInput(first.sessionId, bulk)
  const received: number[] = []
  for (let page = 0; page < 4; page++) received.push(...(await native.terminalPoll(first.sessionId)).bytes as number[])
  expect(received).toEqual(bulk)
  await expect(native.terminalInput('unknown', [])).rejects.toThrow('Unknown terminal')
  await expect(native.terminalInput(first.sessionId, [256])).rejects.toThrow('bytes')
  await expect(native.terminalInput(first.sessionId, 'echo injected')).rejects.toThrow('bytes')
  await expect(native.terminalResize(first.sessionId, 0, 80)).rejects.toThrow('dimensions')
  await native.terminalClose(first.sessionId)
  expect(alive(firstPid)).toBe(false)
  expect(alive(secondPid)).toBe(true)
  store.putDoc('client_project_v1', project.id, { ...project, validation: 'pending' })
  await expect(native.terminalPoll(second.sessionId)).rejects.toThrow('explicit validation')
  expect(alive(secondPid)).toBe(false)
})

test.each([
  ['bounded output', `process.stdout.write('x'.repeat(4096));`, { maxResponseBytes: 1024 }, 'exceeds limit'],
  ['timeout', `setInterval(()=>{},1000);`, { requestTimeoutMs: 150 }, 'timed out'],
  ['EOF', `process.exit(0);`, {}, 'disconnected'],
  ['invalid JSON', `process.stdout.write('not-json\\n');`, {}, 'disconnected'],
  ['unsolicited frames', `process.stdout.write('{"version":1,"ok":true,"result":{}}\\n{"version":1,"ok":true,"result":{}}\\n');`, {}, 'disconnected'],
] as const)('fails closed on %s and reaps the process', async (_name, behavior, options, expected) => {
  const source = `import fs from 'node:fs'; fs.writeFileSync(process.argv[3]+'/.worker-pid',String(process.pid)); process.stdin.once('data',()=>{${behavior}});`
  const { native, project, root } = fixture(source, options)
  await expect(native.preview(project.id, 'file.txt')).rejects.toThrow(expected)
  await native.close()
  expect(alive(Number(readFileSync(path.join(root, '.worker-pid'))))).toBe(false)
})

test('shutdown kills a worker process group which refuses graceful EOF', async () => {
  const source = `import fs from 'node:fs'; import {spawn} from 'node:child_process'; process.on('SIGTERM',()=>{}); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(process.argv[3]+'/.child-pid',String(child.pid)); fs.writeFileSync(process.argv[3]+'/.worker-pid',String(process.pid)); process.stdin.on('data',()=>process.stdout.write('{"version":1,"ok":true,"result":{}}\\n')); process.stdin.resume(); setInterval(()=>{},1000);`
  const { native, project, root } = fixture(source)
  await native.terminalOpen(project.id)
  const pid = Number(readFileSync(path.join(root, '.worker-pid')))
  const childPid = Number(readFileSync(path.join(root, '.child-pid')))
  await native.close()
  expect(alive(pid)).toBe(false)
  expect(alive(childPid)).toBe(false)
  await expect(native.terminalOpen(project.id)).rejects.toThrow('unavailable')
})

test('worker rejection text and diagnostics do not expose native secrets', async () => {
  const source = `process.stderr.write('private-native-diagnostic'); process.stdin.once('data',()=>process.stdout.write(JSON.stringify({version:1,ok:false,error:'private-native-diagnostic'})+'\\n'));`
  const { native, project } = fixture(source)
  await expect(native.preview(project.id, 'file.txt')).rejects.toThrow(/^Native operation rejected[.]$/)
})

test('missing native capability configuration has no executable fallback', async () => {
  const { store, project } = fixture()
  const previous = process.env.LOFIBOT_NATIVE_WORKER_BIN
  delete process.env.LOFIBOT_NATIVE_WORKER_BIN
  const native = createNativeClient({ store })
  try { await expect(native.preview(project.id, 'file.txt')).rejects.toThrow('unavailable') }
  finally { await native.close(); if (previous === undefined) delete process.env.LOFIBOT_NATIVE_WORKER_BIN; else process.env.LOFIBOT_NATIVE_WORKER_BIN = previous }
})

test('rejects relative executable configuration and request-controlled authority', () => {
  const { store } = fixture()
  expect(() => createNativeClient({ executable: 'worker --shell', store })).toThrow('configuration')
  expect(() => createNativeClient({ executable: '/worker\0args', store })).toThrow('configuration')
})

// Opt-in integration test uses the real compiled protected Rust worker; ordinary
// pnpm test remains portable and does not need cargo or native GUI libraries.
test.skipIf(!process.env.LOFIBOT_TEST_NATIVE_WORKER)('real Rust worker confines previews and validates Git roots', async () => {
  const { native: unused, store, state, root } = fixture()
  await unused.close()
  execFileSync('/usr/bin/git', ['-c', 'init.defaultBranch=main', 'init', root], { stdio: 'ignore' })
  writeFileSync(path.join(root, 'file.txt'), 'real protected worker')
  const native = createNativeClient({ executable: process.env.LOFIBOT_TEST_NATIVE_WORKER, store })
  try {
    const project = state.registerValidatedProjectRoot(await native.validateRoot(root))
    expect(await native.preview(project.id, 'file.txt')).toEqual({ text: 'real protected worker' })
    expect((await native.files(project.id)).files.some(file => file.name === 'file.txt')).toBe(true)
    await expect(native.preview(project.id, '../outside')).rejects.toThrow('project-relative')
    const nested = path.join(root, 'nested'); mkdirSync(nested)
    await expect(native.validateRoot(nested)).rejects.toThrow('rejected')
    await expect(native.preview(project.id, '.git/config')).rejects.toThrow('project-relative')
  } finally { await native.close() }
})

test('natural exits, terminal errors and disconnects release quota without explicit frontend close', async () => {
  const source = `import fs from 'node:fs'; import readline from 'node:readline'; for await(const line of readline.createInterface({input:process.stdin})) {const q=JSON.parse(line);let result={};if(q.op==='terminal_poll'){const mode=fs.readFileSync(process.argv[3]+'/.mode','utf8');if(mode==='disconnect')process.exit(0);result=mode==='exit'?{type:'exit',code:0}:{type:'error'};}process.stdout.write(JSON.stringify({version:1,ok:true,result})+'\\n');}`
  const { native, project, root } = fixture(source)
  for (let cycle = 0; cycle < 54; cycle++) {
    const mode = ['exit', 'error', 'disconnect'][cycle % 3]
    writeFileSync(path.join(root, '.mode'), mode)
    const { sessionId } = await native.terminalOpen(project.id)
    if (mode === 'disconnect') await expect(native.terminalPoll(sessionId)).rejects.toThrow('disconnected')
    else expect((await native.terminalPoll(sessionId)).type).toBe(mode)
    await expect(native.terminalPoll(sessionId)).rejects.toThrow('Unknown terminal')
  }
})

test.skipIf(!process.env.LOFIBOT_TEST_NATIVE_WORKER)('real worker exits naturally and backend close stops PTY descendants under output backpressure', async () => {
  const { native: unused, store, state, home, root } = fixture()
  await unused.close()
  const previousHome = process.env.HOME, previousShell = process.env.SHELL
  process.env.HOME = home; process.env.SHELL = '/bin/sh'
  const native = createNativeClient({ executable: process.env.LOFIBOT_TEST_NATIVE_WORKER, store })
  const project = state.registerValidatedProjectRoot(root)
  const waitFile = async (name: string): Promise<number> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (existsSync(path.join(root, name))) return Number(readFileSync(path.join(root, name), 'utf8').trim())
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw Error('PTY fixture did not start')
  }
  try {
    const first = await native.terminalOpen(project.id)
    await native.terminalInput(first.sessionId, [...Buffer.from('exit 0\n')])
    let exited = false
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await native.terminalPoll(first.sessionId)).type === 'exit') { exited = true; break }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(exited).toBe(true)
    await expect(native.terminalPoll(first.sessionId)).rejects.toThrow('Unknown terminal')
    const second = await native.terminalOpen(project.id)
    await native.terminalInput(second.sessionId, [...Buffer.from('echo $$ > shell.pid; sleep 60 & echo $! > child.pid; wait\n')])
    const shellPid = await waitFile('shell.pid'), childPid = await waitFile('child.pid')
    expect(alive(shellPid)).toBe(true); expect(alive(childPid)).toBe(true)
    const workerPid = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(shellPid)], { encoding: 'utf8' }).trim())
    const shellGroup = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(shellPid)], { encoding: 'utf8' }).trim())
    expect(shellGroup).toBe(shellPid)
    expect(shellGroup).not.toBe(workerPid)
    const pressure = await native.terminalOpen(project.id)
    await native.terminalInput(pressure.sessionId, [...Buffer.from('echo $$ > pressure.pid; exec /usr/bin/yes\n')])
    const pressurePid = await waitFile('pressure.pid')
    await new Promise(resolve => setTimeout(resolve, 200))
    // No terminal polls: PTY output queue is saturated when stdin closes.
    await native.close()
    for (let attempt = 0; attempt < 100 && (alive(shellPid) || alive(childPid) || alive(pressurePid)); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    const statuses = Object.entries({ workerPid, shellPid, childPid, pressurePid }).map(([role, pid]) => ({ role, pid, ...processStatus(pid) }))
    console.info('[native shutdown] ' + statuses.map(row => `${row.role}=${row.pid} ${row.detail}`).join('; '))
    for (const row of statuses) expect(row.running, `${row.role}=${row.pid} ${row.detail}`).toBe(false)
  } finally {
    await native.close()
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
    if (previousShell === undefined) delete process.env.SHELL; else process.env.SHELL = previousShell
  }
})

test.skipIf(!process.env.LOFIBOT_TEST_NATIVE_WORKER)('real worker linked projects require a validated primary root provided only at startup', async () => {
  const { native: unused, store, state, root, home } = fixture()
  await unused.close()
  execFileSync('/usr/bin/git', ['-c', 'init.defaultBranch=main', 'init', root], { stdio: 'ignore' })
  execFileSync('/usr/bin/git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' })
  const linked = path.join(home, 'linked')
  execFileSync('/usr/bin/git', ['-C', root, 'worktree', 'add', '-b', 'linked-fixture', linked], { stdio: 'ignore' })
  const primary = state.listProjects()[0]
  store.putDoc('client_project_v1', primary.id, { ...primary, enabled: false, validation: 'pending' })
  const native = createNativeClient({ executable: process.env.LOFIBOT_TEST_NATIVE_WORKER, store })
  try {
    await expect(native.validateRoot(linked)).rejects.toThrow('rejected')
    state.registerValidatedProjectRoot(await native.validateRoot(root))
    const project = state.registerValidatedProjectRoot(await native.validateRoot(linked))
    writeFileSync(path.join(linked, 'linked.txt'), 'shared primary trust')
    expect(await native.preview(project.id, 'linked.txt')).toEqual({ text: 'shared primary trust' })
    if (process.platform === 'darwin') expect((await native.gitStatus(project.id)).text).toContain('linked.txt')
    else await expect(native.gitStatus(project.id)).rejects.toMatchObject({ status: 501 })
  } finally { await native.close() }
})


test('terminal idle leases reap disconnected views while polling renews background sessions', async () => {
  const { native, project, root } = fixture(stub, { terminalIdleMs: 60000 })
  const active = await native.terminalOpen(project.id)
  const activePid = Number(readFileSync(path.join(root, '.worker-pid')))
  const background = await native.terminalOpen(project.id)
  const backgroundPid = Number(readFileSync(path.join(root, '.worker-pid')))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    // Every attached tab polls independently, including background tabs.
    await native.terminalPoll(active.sessionId)
    await native.terminalPoll(background.sessionId)
    await vi.advanceTimersByTimeAsync(40000)
    await native.terminalPoll(active.sessionId)
    await native.terminalPoll(background.sessionId)
    await vi.advanceTimersByTimeAsync(25000)
    expect(await native.terminalPoll(active.sessionId)).toMatchObject({ type: 'output' })
    expect(await native.terminalPoll(background.sessionId)).toMatchObject({ type: 'output' })
    expect(alive(activePid)).toBe(true)
    expect(alive(backgroundPid)).toBe(true)
    // Stop renewing: a killed host must not leave its sessions resident.
    await vi.advanceTimersByTimeAsync(60001)
    await expect(native.terminalPoll(active.sessionId)).rejects.toMatchObject({ status: 404 })
    await expect(native.terminalPoll(background.sessionId)).rejects.toMatchObject({ status: 404 })
    await native.close()
    expect(alive(activePid)).toBe(false)
    expect(alive(backgroundPid)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

test('an open never polled expires and releases its worker without a frontend close', async () => {
  const { native, project, root } = fixture(stub, { terminalIdleMs: 50 })
  const { sessionId } = await native.terminalOpen(project.id)
  const pid = Number(readFileSync(path.join(root, '.worker-pid')))
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  expect(alive(pid)).toBe(false)
  await expect(native.terminalPoll(sessionId)).rejects.toMatchObject({ status: 404 })
  const next = await native.terminalOpen(project.id)
  await native.terminalClose(next.sessionId)
})


test('valid input and resize renew leases while rejected input cannot keep a dead view alive', async () => {
  const { native, project, root } = fixture(stub, { terminalIdleMs: 60000 })
  const { sessionId } = await native.terminalOpen(project.id)
  const pid = Number(readFileSync(path.join(root, '.worker-pid')))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await native.terminalInput(sessionId, [65])
    await vi.advanceTimersByTimeAsync(40000)
    await native.terminalInput(sessionId, [])
    await vi.advanceTimersByTimeAsync(40000)
    await native.terminalResize(sessionId, 30, 90)
    await vi.advanceTimersByTimeAsync(40000)
    expect(alive(pid)).toBe(true)
    await expect(native.terminalInput(sessionId, [256])).rejects.toThrow('bytes')
    await expect(native.terminalResize(sessionId, 0, 90)).rejects.toThrow('dimensions')
    await vi.advanceTimersByTimeAsync(20001)
    await expect(native.terminalPoll(sessionId)).rejects.toMatchObject({ status: 404 })
    await native.close()
    expect(alive(pid)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
