import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createNativeClient, type NativeClient } from '../src/client/native.ts'
import { ClientState } from '../src/client/state.ts'
import { createWorkspaceRoutes } from '../src/client/workspace-routes.ts'
import { Store } from '../src/store/sqlite.ts'

const fixtures: { home: string; native: NativeClient; store: Store }[] = []
afterEach(async () => {
  for (const { home, native, store } of fixtures.splice(0)) { await native.close(); store.close(); rmSync(home, { recursive: true, force: true }) }
})
function fixture(polls: object[] = [{ type: 'output', bytes: [65] }]) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-routes-')))
  const root = path.join(home, 'project'); mkdirSync(root)
  const executable = path.join(home, 'worker.mjs')
  writeFileSync(executable, '#!' + process.execPath + `
import fs from 'node:fs'; import readline from 'node:readline';
fs.writeFileSync(process.argv[3]+'/.spawned','yes');
const polls=${JSON.stringify(polls)}; let poll=0;
for await(const line of readline.createInterface({input:process.stdin})) {
 const q=JSON.parse(line); let result={};
 if(q.op==='validate_project')result={validated:true,git_inspection:true};
 if(q.op==='git_status')result={changes:[],filters_disabled:false};
 if(q.op==='git_diff')result={bytes:[100,105,102,102]};
 if(q.op==='files')result={entries:[{name:'hello.ts',kind:'file'}],has_more:false};
 if(q.op==='preview')result=q.image ? {kind:'image',pixels:'A'.repeat(768*1024)} : {kind:'text',text:'hello'};
 if(q.op==='read_media')result={media:'aGVsbG8='};
 if(q.op==='terminal_poll')result=polls[Math.min(poll++,polls.length-1)];
 process.stdout.write(JSON.stringify({version:1,ok:true,result})+'\\n');
}`)
  chmodSync(executable, 0o700)
  const store = new Store(path.join(home, 'profile')), state = new ClientState(store)
  const native = createNativeClient({ executable, store })
  const routes = createWorkspaceRoutes({ state, native })
  fixtures.push({ home, store, native })
  const request = (route: string, method = 'GET', input?: unknown) => routes(new Request('http://127.0.0.1:1234' + route, { method, ...(input === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }) }))
  return { home, root, state, store, native, routes, request }
}

test('register, list and open use one Store identity and the canonical validated root', async () => {
  const { root, request, state } = fixture()
  expect(await request('/not-workspace')).toBeUndefined()
  const registration = await request('/api/workspace/projects/register', 'POST', { root })
  expect(registration?.status).toBe(201)
  const { project } = await registration!.json()
  expect(project).toMatchObject({ root, name: 'project', status: 'ready' })
  expect(state.listProjects()).toHaveLength(1)
  const again = await request('/api/workspace/projects/register', 'POST', { root })
  expect((await again!.json()).project.id).toBe(project.id)
  expect((await (await request('/api/workspace/projects'))!.json()).projects).toEqual([project])
  const open = await request(`/api/workspace/projects/${project.id}/open`, 'POST', {})
  expect(open?.status).toBe(200)
  expect((await open!.json()).project).toEqual(project)
})

test('pending imported roots cannot access IO or open until an explicit validation action', async () => {
  const { root, request, store, state } = fixture()
  const project = state.registerValidatedProjectRoot(root)
  store.putDoc('client_project_v1', project.id, { ...project, enabled: false, validation: 'pending' })
  expect((await (await request('/api/workspace/projects'))!.json()).projects).toEqual([{ id: project.id, name: 'project', status: 'pending' }])
  for (const [operation, method, body] of [
    ['files', 'GET', undefined], ['preview', 'POST', { path: 'hello.ts' }], ['git/status', 'GET', undefined], ['terminal/open', 'POST', {}], ['open', 'POST', {}],
  ] as const) expect((await request(`/api/workspace/projects/${project.id}/${operation}`, method, body))?.status).toBe(409)
  expect(existsSync(path.join(root, '.spawned'))).toBe(false)
  expect((await request(`/api/workspace/projects/${project.id}/validate`, 'POST', {}))?.status).toBe(200)
  expect(state.listProjects()[0]).toMatchObject({ id: project.id, enabled: true, validation: 'validated' })
  expect((await request(`/api/workspace/projects/${project.id}/files`))?.status).toBe(200)
})

test('files, Git and byte-terminal route shapes match the shared frontend contract', async () => {
  const { root, request, state } = fixture()
  const { id } = state.registerValidatedProjectRoot(root)
  const base = '/api/workspace/projects/' + id
  expect(await (await request(base + '/files'))!.json()).toEqual({ files: [{ path: 'hello.ts', name: 'hello.ts', type: 'file' }] })
  expect(await (await request(base + '/preview', 'POST', { path: 'hello.ts' }))!.json()).toEqual({ text: 'hello' })
  const image = await (await request(base + '/preview', 'POST', { path: 'hello.png', image: true }))!.json()
  expect(image.image).toHaveLength(768 * 1024)
  expect(await (await request(base + '/media?path=hello.png'))!.json()).toEqual({ media: 'aGVsbG8=' })
  expect(await (await request(base + '/git/status'))!.json()).toEqual({ text: '' })
  expect(await (await request(base + '/git/diff?path=hello.ts'))!.json()).toEqual({ text: 'diff' })
  const opened = await request(base + '/terminal/open', 'POST', {})
  const { sessionId } = await opened!.json()
  const terminal = '/api/workspace/terminal/' + sessionId
  expect((await request(terminal + '/input', 'POST', { bytes: [27, 91, 65] }))?.status).toBe(200)
  expect((await request(terminal + '/resize', 'POST', { rows: 32, cols: 120 }))?.status).toBe(200)
  expect(await (await request(terminal + '/poll', 'POST', {}))!.json()).toEqual({ output: 'A' })
  expect((await request(terminal + '/close', 'POST', {}))?.status).toBe(200)
  expect((await request(terminal + '/poll', 'POST', {}))?.status).toBe(404)
})

test('malformed IDs, bodies, traversal, arbitrary executables and unsupported operations fail closed', async () => {
  const { root, request, routes, state } = fixture()
  const { id } = state.registerValidatedProjectRoot(root)
  const base = '/api/workspace/projects/' + id
  for (const [route, method, input, status] of [
    ['/api/workspace/projects/unknown/files', 'GET', undefined, 404],
    ['/api/workspace/projects/%2Fetc/files', 'GET', undefined, 404],
    [base + '/shell', 'POST', { command: 'ls' }, 404],
    [base + '/files?path=../outside', 'GET', undefined, 400],
    [base + '/files?path=&path=outside', 'GET', undefined, 400],
    [base + '/files?root=/etc', 'GET', undefined, 400],
    [base + '/preview', 'POST', { path: '/etc/passwd' }, 400],
    [base + '/preview', 'POST', { path: 'hello.ts', executable: '/bin/sh' }, 400],
    [base + '/terminal/open', 'POST', { command: 'ls' }, 400],
    [base + '/terminal/open', 'POST', { rows: 0 }, 400],
    ['/api/workspace/projects/register', 'POST', { root, executable: '/bin/sh' }, 400],
    ['/api/workspace/projects/register', 'POST', { root: false }, 400],
    [base + '/open', 'POST', { root: '/' }, 400],
  ] as const) expect((await request(route, method, input))?.status).toBe(status)
  expect(existsSync(path.join(root, '.spawned'))).toBe(false)
  expect((await routes(new Request('http://127.0.0.1:1234' + base + '/preview', { method: 'POST', body: '{broken', headers: { 'content-type': 'application/json' } })))?.status).toBe(400)
  expect((await routes(new Request('http://127.0.0.1:1234' + base + '/preview', { method: 'POST', body: '{}' })))?.status).toBe(415)
  const oversized = await routes(new Request('http://127.0.0.1:1234' + base + '/preview', { method: 'POST', body: JSON.stringify({ path: 'x'.repeat(524_289) }), headers: { 'content-type': 'application/json' } }))
  expect(oversized?.status).toBe(413)
})

test('invalid native executable configuration cannot mutate project state', () => {
  const { store, state } = fixture()
  expect(() => createNativeClient({ store, executable: '' })).toThrow('configuration')
  expect(state.listProjects()).toEqual([])
})

test('terminal output preserves UTF8 split across polling frames and flushes at exit', async () => {
  const { root, state, request, routes } = fixture([
    { type: 'output', bytes: [0xe4, 0xb8] }, { type: 'output', bytes: [0xad, 0xe6] }, { type: 'exit', code: 0 },
  ])
  const project = state.registerValidatedProjectRoot(root)
  const { sessionId } = await (await request(`/api/workspace/projects/${project.id}/terminal/open`, 'POST', {}))!.json()
  const poll = () => request(`/api/workspace/terminal/${sessionId}/poll`, 'POST', {})
  expect(await (await poll())!.json()).toEqual({ output: '' })
  expect(await (await poll())!.json()).toEqual({ output: '中' })
  expect(await (await poll())!.json()).toEqual({ output: '�', exited: true })
  routes.close()
})

test('library file stars persist in the profile and remain scoped to the project', async () => {
  const { home, root, request, state } = fixture()
  const { id } = state.registerValidatedProjectRoot(root)
  const otherRoot = path.join(home, 'other')
  mkdirSync(otherRoot)
  const other = state.registerValidatedProjectRoot(otherRoot)
  const base = '/api/workspace/projects/' + id
  const file = { path: 'hello.ts', starred: true }
  expect((await request(base + '/star', 'POST', { ...file, path: '../hello.ts' }))?.status).toBe(400)
  expect(await (await request(base + '/star', 'POST', file))!.json()).toEqual(file)
  const reopened = new Store(path.join(home, 'profile'))
  try {
    expect(new ClientState(reopened).isLibraryFileStarred(id, file.path)).toBe(true)
  } finally {
    reopened.close()
  }
  const list = async (projectId: string) => (await request('/api/workspace/projects/' + projectId + '/files'))!.json()
  expect((await list(id)).files[0]).toMatchObject(file)
  expect((await list(other.id)).files[0]).not.toHaveProperty('starred')
  expect((await request(base + '/star', 'POST', { ...file, starred: false }))?.status).toBe(200)
  expect((await list(id)).files[0]).not.toHaveProperty('starred')
})
