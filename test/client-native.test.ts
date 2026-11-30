import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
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
 if(q.op==='git_status') result={changes:[{path:'file.txt',staged:null,unstaged:77,untracked:false}],filters_disabled:true};
 else if(q.op==='files'||q.op==='files_next') result={entries:[{name:'file'+(page++)+'.txt',kind:'file'}],has_more:page<2};
 else if(q.op==='preview') result={kind:'text',text:JSON.stringify({root,args:process.argv.slice(2),secret:process.env.LOFIBOT_TEST_SECRET??null,pid:process.pid})};
 else if(q.op==='git_diff') result={bytes:[112,97,116,99,104]};
 else if(q.op==='terminal_input') output.push(...q.bytes);
 else if(q.op==='terminal_poll') result={type:'output',bytes:output.splice(0,16384)};
 process.stdout.write(JSON.stringify({version:1,ok:true,result})+'\\n');
}
`
function fixture(source = stub, options: { requestTimeoutMs?: number; maxResponseBytes?: number } = {}) {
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
function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }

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

test('terminal tabs are independent, retain raw bytes and close only explicitly or on shutdown', async () => {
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
