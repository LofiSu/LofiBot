import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
const load = () => import(pathToFileURL(process.cwd() + '/src/client/web/workspace.mjs').href);
afterEach(() => vi.useRealTimers());
describe('shared workspace controller', () => {
  it('requires explicit validation before opening imported projects and previews file text', async () => {
    const { createWorkspaceController } = await load();
    const calls: { path: string; body?: unknown }[] = [];
    const transport = { async request(path: string, init?: RequestInit) {
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path.endsWith('/projects')) return Response.json({ projects: [{ id: 'old', name: 'Imported', status: 'pending' }] });
      if (path.endsWith('/validate')) return Response.json({ project: { id: 'old', name: 'Imported', status: 'ready' } });
      if (path.endsWith('/preview')) return Response.json({ text: '<script>hostile</script>', truncated: false });
      if (path.includes('/files')) return Response.json({ files: [{ path: 'src/a.ts', name: 'a.ts', type: 'file' }], nextCursor: null });
      return Response.json({});
    } };
    const controller = createWorkspaceController(transport);
    await controller.loadProjects();
    await expect(controller.openProject('old')).rejects.toThrow(/validat/i);
    expect(calls.some(call => call.path.endsWith('/open'))).toBe(false);
    await controller.validateProject('old');
    await controller.openProject('old');
    await controller.preview('src/a.ts');
    expect(controller.getSnapshot().preview.text).toBe('<script>hostile</script>');
    expect(calls.at(-1)).toEqual({ path: '/api/workspace/projects/old/preview', body: { path: 'src/a.ts' } });
    controller.dispose();
  });
  it('keeps a real terminal session across hidden tabs and closes only on disposal', async () => {
    vi.useFakeTimers();
    const { createWorkspaceController } = await load();
    const calls: { path: string; body?: unknown }[] = [];
    let onData: ((text: string) => void) | undefined;
    let dataDisposed = 0; let terminalDisposed = 0;
    const writes: string[] = [];
    const terminal = { cols: 90, rows: 24, open() {}, write: (text: string) => writes.push(text), focus() {},
      onData: (listener: (text: string) => void) => { onData = listener; return { dispose: () => dataDisposed++ }; },
      dispose: () => terminalDisposed++ };
    const controller = createWorkspaceController({ async request(path: string, init?: RequestInit) {
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path.endsWith('/projects')) return Response.json({ projects: [{ id: 'p', name: 'Project', status: 'ready' }] });
      if (path.endsWith('/terminal/open')) return Response.json({ sessionId: 'pty1' });
      if (path.endsWith('/poll')) return Response.json({ output: '\u001b[32mready\u001b[0m', exited: false });
      return Response.json({ files: [] });
    } });
    await controller.loadProjects(); await controller.openProject('p');
    await controller.openTerminal({}, () => terminal);
    onData?.('你好\r'); await Promise.resolve();
    expect(calls.find(call => call.path.endsWith('/input'))?.body).toEqual({ bytes: [...new TextEncoder().encode('你好\r')] });
    await vi.advanceTimersByTimeAsync(300);
    expect(writes.join('')).toContain('ready');
    controller.setTab('files'); controller.setTab('terminal');
    expect(calls.filter(call => call.path.endsWith('/terminal/open'))).toHaveLength(1);
    expect(calls.some(call => call.path.endsWith('/close'))).toBe(false);
    await controller.dispose(); await controller.dispose();
    expect(calls.filter(call => call.path.endsWith('/close'))).toHaveLength(1);
    expect(dataDisposed).toBe(1); expect(terminalDisposed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('renders shared host-independent controls and keeps untrusted previews as text nodes', async () => {
  const { createWorkspace } = await load();
  const refs: { current: any }[] = []; let cursor = 0;
  const React = {
    Fragment: 'fragment',
    createElement: (type: unknown, props: any, ...children: any[]) => ({ type, props, children: children.flat() }),
    useRef(initial: unknown) { return refs[cursor++] ?? (refs[cursor-1] = { current: initial }); },
    useEffect() {},
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  };
  const BotWorkbench = () => null;
  const Workspace = createWorkspace(React, { BotWorkbench, transport: { async request(path: string) {
    if (path.endsWith('/projects')) return Response.json({ projects: [{ id:'p',name:'Project',status:'ready' }] });
    if (path.endsWith('/preview')) return Response.json({ text:'<img src=x onerror=alert(1)>' });
    return Response.json({ files:[] });
  } } });
  Workspace();
  const controller = refs[0]!.current;
  await controller.loadProjects(); await controller.openProject('p'); await controller.preview('evil.txt');
  controller.setTab('files'); cursor = 0;
  const tree = Workspace();
  const nodes: any[] = [];
  const walk = (node: any) => { if (!node || typeof node !== 'object') return; nodes.push(node); node.children?.forEach(walk); };
  walk(tree);
  expect(nodes.find(node => node.type===BotWorkbench)).toBeDefined();
  expect(nodes.filter(node => node.props?.role==='tab').map(node=>node.children[0])).toEqual(['Bots','Files','Git','Terminal','Tasks','Activity','Settings']);
  expect(nodes.find(node => node.props?.['aria-label']==='File preview').children).toEqual(['<img src=x onerror=alert(1)>']);
  expect(nodes.some(node => node.props?.dangerouslySetInnerHTML)).toBe(false);
  // xterm owns keyboard and IME composition: no wrapper Enter/send handler exists.
  expect(nodes.find(node=>node.props?.['aria-label']==='Project terminal').props.onKeyDown).toBeUndefined();
  await controller.dispose();
});

it('closes a terminal that finishes opening after the workspace was disposed', async () => {
  const { createWorkspaceController } = await load();
  let opened: ((response: Response) => void) | undefined;
  const pending = new Promise<Response>(resolve => { opened = resolve; });
  const closed: string[] = []; let disposed = 0;
  const controller = createWorkspaceController({ async request(path: string) {
    if (path.endsWith('/projects')) return Response.json({ projects:[{id:'p',name:'P',status:'ready'}] });
    if (path.endsWith('/terminal/open')) return pending;
    if (path.endsWith('/close')) closed.push(path);
    return Response.json({ files:[] });
  } });
  await controller.loadProjects(); await controller.openProject('p');
  const opening = controller.openTerminal({}, () => ({ cols:80,rows:24,open(){},dispose(){disposed++;} }));
  await Promise.resolve(); const cleanup = controller.dispose(); expect(controller.dispose()).toBe(cleanup);
  opened!(Response.json({sessionId:'late'})); await opening; await cleanup;
  expect(closed).toEqual(['/api/workspace/terminal/late/close']);
  expect(disposed).toBe(1);
});

it('keeps both projects shells alive through project and workspace tab switches',async()=>{
 const {createWorkspaceController}=await load();const calls:string[]=[];let opened=0;
 const controller=createWorkspaceController({async request(path:string){calls.push(path);return Response.json(path.endsWith('/projects')?{projects:[{id:'a',name:'A',status:'ready'},{id:'b',name:'B',status:'ready'}]}:path.endsWith('/terminal/open')?{sessionId:'session'+(++opened)}:path.endsWith('/poll')?{output:'',exited:false}:{files:[]});}});
 const terminal=()=>({cols:80,rows:24,open(){},write(){},focus(){},onData(){return{dispose(){}};},dispose(){}});
 await controller.loadProjects();await controller.openProject('a');const a=await controller.openTerminal({},terminal);
 await controller.openProject('b');const b=await controller.openTerminal({},terminal);controller.setTab('files');controller.setTab('terminal');controller.selectTerminal(a);
 expect(controller.getSnapshot().terminalTabs.map((tab:any)=>tab.projectId)).toEqual(['a','b']);
 expect(controller.getSnapshot().activeTerminalId).toBe(a);expect(calls.filter(path=>path.endsWith('/close'))).toEqual([]);
 await controller.closeTerminal(b);expect(calls.filter(path=>path.endsWith('/close'))).toEqual(['/api/workspace/terminal/session2/close']);
 await controller.dispose();expect(calls.filter(path=>path.endsWith('/close'))).toHaveLength(2);
});

it('registers owner-selected roots, binds explicit conversations, and offers a new conversation only on a genuine mismatch',async()=>{
 const {createWorkspaceController}=await load();const calls:any[]=[];let conflict=false;
 const controller=createWorkspaceController({async request(path:string,init?:RequestInit){const body=init?.body?JSON.parse(String(init.body)):undefined;calls.push({path,body});
 if(path.endsWith('/projects'))return Response.json({projects:[{id:'old',name:'Old',status:'ready'}]});
 if(path.endsWith('/register'))return body.root==='/bad'?Response.json({error:'Not a Git checkout'},{status:400}):Response.json({project:{id:'new',name:'New',status:'ready'}});
 if(path.endsWith('/conversations'))return Response.json({bot:{id:'b'},conversationId:'new-conversation',project:{id:'new',name:'New',status:'ready'}});
 if(path.endsWith('/open')&&conflict&&body.conversationId==='existing')return Response.json({code:'conversation_project_conflict',error:'Different project'},{status:409});return Response.json({files:[]});}});
 await controller.loadProjects();await controller.openProject('old','existing');expect(calls.find(call=>call.path.endsWith('/old/open')).body).toEqual({conversationId:'existing'});
 await expect(controller.registerProject('/bad')).rejects.toThrow(/Git/);expect(controller.getSnapshot().projectId).toBe('old');
 await controller.registerProject('/new');expect(controller.getSnapshot().candidateId).toBe('new');expect(controller.getSnapshot().projectId).toBe('old');
 conflict=true;await expect(controller.openProject('new','existing')).rejects.toThrow();expect(controller.getSnapshot().projectConflict.projectId).toBe('new');
 expect(calls.some(call=>call.path.endsWith('/conversations'))).toBe(false);const created=await controller.newProjectConversation();expect(created.conversationId).toBe('new-conversation');expect(controller.getSnapshot().projectId).toBe('new');expect(controller.getSnapshot().botInventoryRevision).toBe(1);await controller.dispose();
});

it('does not offer a new conversation for unrelated project validation conflicts',async()=>{
 const {createWorkspaceController}=await load();let mutations=0;
 const controller=createWorkspaceController({async request(path:string){if(path.endsWith('/projects'))return Response.json({projects:[{id:'p',name:'Pending elsewhere',status:'ready'}]});mutations++;return Response.json({error:'Project requires validation'},{status:409});}});
 await controller.loadProjects();await expect(controller.openProject('p','chat')).rejects.toThrow();expect(controller.getSnapshot().projectConflict).toBeNull();await expect(controller.newProjectConversation()).rejects.toThrow();expect(mutations).toBe(1);expect(controller.getSnapshot().terminalTabs).toEqual([]);await controller.dispose();
});

it('waits for an explicit tab close already in flight when the whole workspace unloads',async()=>{
 const {createWorkspaceController}=await load();let finish: (()=>void)|undefined;
 const closeResponse=new Promise<void>(resolve=>{finish=resolve;});
 const controller=createWorkspaceController({async request(path:string){if(path.endsWith('/close'))await closeResponse;return Response.json(path.endsWith('/projects')?{projects:[{id:'p',name:'P',status:'ready'}]}:path.endsWith('/terminal/open')?{sessionId:'owned'}:path.endsWith('/poll')?{output:'',exited:false}:{files:[]});}});
 await controller.loadProjects();await controller.openProject('p');
 const id=await controller.openTerminal({},()=>({cols:80,rows:24,open(){},write(){},focus(){},onData(){return{dispose(){}};},dispose(){}}));
 const closingTab=controller.closeTerminal(id);const disposing=controller.dispose();let settled=false;void disposing.then(()=>{settled=true;});await new Promise(resolve=>setTimeout(resolve,0));expect(settled).toBe(false);
 finish!();await closingTab;await disposing;
});
