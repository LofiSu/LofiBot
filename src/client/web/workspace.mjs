import { createSharedSettings, preferenceWorkspaceTab, workspacePreferenceTab } from './settings.mjs';
import { createTaskInspector } from './inspector.mjs';
/** @typedef {{id:string,name:string,status:'ready'|'pending'}} WorkspaceProject
 * @typedef {{path:string,name:string,type:'file'|'directory'}} WorkspaceFile
 * @typedef {{dispose:()=>void}} Disposable
 * @typedef {{cols:number,rows:number,open:(element:HTMLElement)=>void,write:(data:string)=>void,
 * focus:()=>void,onData:(listener:(data:string)=>void)=>Disposable,
 * onResize?:(listener:(size:{cols:number,rows:number})=>void)=>Disposable,
 * resize?:(cols:number,rows:number)=>void,dispose:()=>void}} WorkspaceTerminal
 * @typedef {(options:{cursorBlink:boolean,convertEol:boolean,scrollback:number})=>WorkspaceTerminal|Promise<WorkspaceTerminal>} TerminalFactory
 * @typedef {{request:(path:string,init?:RequestInit)=>Promise<Response>}} WorkspaceTransport
 */
/**
 * Authenticated workspace transport contract (JSON Responses; non-2xx rejects).
 * GET /api/workspace/projects -> {projects: Array<{id,name,status:'ready'|'pending'}>}
 * POST /api/workspace/projects/:id/validate -> {project:{id,name,status}}
 * POST /api/workspace/projects/:id/open -> {}
 * GET /api/workspace/projects/:id/files?path=&cursor= ->
 *   {files:Array<{path,name,type:'file'|'directory'}>,nextCursor?:string|null}
 * POST /api/workspace/projects/:id/preview {path} -> {text:string,truncated?:boolean}
 * GET /api/workspace/projects/:id/git/status -> {text:string,changes?:Array<{path,status}>}
 * GET /api/workspace/projects/:id/git/diff?path= -> {text:string,truncated?:boolean}
 * POST /api/workspace/projects/:id/terminal/open {cols,rows} -> {sessionId:string}
 * POST /api/workspace/terminal/:sessionId/input {bytes:number[]} -> {}
 * POST /api/workspace/terminal/:sessionId/resize {cols,rows} -> {}
 * POST /api/workspace/terminal/:sessionId/poll {} -> {output:string,exited?:boolean}
 * POST /api/workspace/terminal/:sessionId/close {} -> {}
 * The server alone resolves canonical roots and validates project authority.
 * TerminalFactory(element options) returns an xterm-compatible terminal instance;
 * hosts inject the real @xterm/xterm Terminal and load its stylesheet.
 */

const encode = encodeURIComponent;
const tabs = new Set(['bots', 'files', 'git', 'terminal', 'tasks', 'activity', 'settings']);
/** @param {WorkspaceTransport} transport */
export function createWorkspaceController(transport) {
  let snapshot = { tab: 'bots', projects: [], candidateId: '', projectId: '', files: [], filePath: '', nextCursor: null,
    preview: null, git: null, diff: null, error: '', terminalStatus: 'idle' };
  const listeners = new Set();
  const abort = new AbortController();
  let disposed = false;
  let generation = 0;
  let terminalState = null;
  const update = patch => { if (!disposed) { snapshot = { ...snapshot, ...patch }; for (const listener of listeners) listener(); } };
  async function request(path, body, signal = abort.signal) {
    const response = await transport.request(path, { signal, ...(body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) });
    if (!response.ok) {
      let detail;
      try { detail = (await response.json()).error; } catch { /* status remains available */ }
      throw new Error(typeof detail === 'string' ? detail : `Workspace request failed (${response.status}).`);
    }
    return response.status === 204 ? {} : response.json();
  }
  const fail = error => { if (!disposed && error?.name !== 'AbortError') update({ error: error.message ?? String(error) }); };
  const projectPath = (id = snapshot.projectId) => {
    if (!id) throw new Error('Select and open a validated project first.');
    return '/api/workspace/projects/' + encode(id);
  };
  // Closing uses an independent signal: cancelling outstanding reads must not cancel cleanup.
  function closeSession(sessionId) {
    const signal = new AbortController().signal;
    return request('/api/workspace/terminal/' + encode(sessionId) + '/close', {}, signal).catch(() => {});
  }
  async function closeTerminal() {
    const current = terminalState;
    if (!current) return;
    terminalState = null;
    current.disposed = true;
    current.abort.abort();
    clearTimeout(current.timer);
    for (const subscription of current.subscriptions) subscription.dispose();
    current.observer?.disconnect();
    current.terminal?.dispose();
    update({ terminalStatus: 'idle' });
    if (current.sessionId) await closeSession(current.sessionId);
  }
  async function terminalOperation(current, operation, body) {
    return request('/api/workspace/terminal/' + encode(current.sessionId) + '/' + operation, body, current.abort.signal);
  }
  async function poll(current) {
    if (current.disposed || disposed) return;
    try {
      const result = await terminalOperation(current, 'poll', {});
      if (current.disposed || disposed) return;
      if (typeof result.output === 'string' && result.output) current.terminal.write(result.output);
      if (result.exited) { update({ terminalStatus: 'exited' }); return; }
      current.timer = setTimeout(() => void poll(current), 250);
    } catch (error) { if (!current.disposed) { fail(error); update({ terminalStatus: 'failed' }); } }
  }
  const api = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setTab(tab) { if (tabs.has(tab)) { update({ tab }); if (tab === 'terminal') terminalState?.terminal?.focus(); } },
    chooseProject(candidateId) { update({ candidateId }); },
    reportError: fail,
    async loadProjects() {
      const result = await request('/api/workspace/projects');
      if (!Array.isArray(result.projects)) throw new Error('Invalid project catalog.');
      update({ projects: result.projects, error: '' });
    },
    async validateProject(id) {
      if (!snapshot.projects.some(project => project.id === id)) throw new Error('Project not found.');
      const result = await request(projectPath(id) + '/validate', {});
      if (!result.project || result.project.id !== id) throw new Error('Invalid project validation response.');
      update({ projects: snapshot.projects.map(project => project.id === id ? result.project : project), error: '' });
    },
    async openProject(id) {
      if (snapshot.projects.find(project => project.id === id)?.status !== 'ready') throw new Error('Project requires explicit validation.');
      const turn = ++generation;
      await request(projectPath(id) + '/open', {});
      if (disposed || generation !== turn) return;
      await closeTerminal();
      if (disposed || generation !== turn) return;
      update({ projectId: id, candidateId: id, files: [], filePath: '', nextCursor: null, preview: null, git: null, diff: null, error: '' });
      await api.listFiles('');
    },
    async listFiles(path = '', cursor = null) {
      const turn = generation;
      const query = new URLSearchParams({ path }); if (cursor) query.set('cursor', cursor);
      const result = await request(projectPath() + '/files?' + query);
      if (turn !== generation || disposed) return;
      update({ files: cursor ? [...snapshot.files, ...(result.files ?? [])] : result.files ?? [], filePath: path, nextCursor: result.nextCursor ?? null, error: '' });
    },
    async preview(path) {
      const turn = generation;
      const result = await request(projectPath() + '/preview', { path });
      if (turn === generation) update({ preview: { path, text: result.text ?? '', truncated: result.truncated === true }, error: '' });
    },
    async gitStatus() {
      const turn = generation; const result = await request(projectPath() + '/git/status');
      if (turn === generation) update({ git: result, error: '' });
    },
    async gitDiff(path = '') {
      const turn = generation;
      const result = await request(projectPath() + '/git/diff?' + new URLSearchParams({ path }));
      if (turn === generation) update({ diff: { path, text: result.text ?? '', truncated: result.truncated === true }, error: '' });
    },
    /** @param {HTMLElement} element @param {TerminalFactory} terminalFactory */
    async openTerminal(element, terminalFactory) {
      if (terminalState) { terminalState.terminal?.focus(); return; }
      const path = projectPath();
      if (typeof terminalFactory !== 'function') throw new Error('This host has not connected its terminal renderer.');
      const current = { disposed: false, abort: new AbortController(), terminal: null, sessionId: null, subscriptions: [], timer: null, observer: null, input: Promise.resolve() };
      terminalState = current;
      update({ terminalStatus: 'opening', error: '' });
      try {
        const terminal = await terminalFactory({ cursorBlink: true, convertEol: false, scrollback: 5000 });
        current.terminal = terminal;
        if (current.disposed || disposed) { terminal.dispose(); return; }
        terminal.open(element);
        const result = await request(path + '/terminal/open', { cols: terminal.cols || 80, rows: terminal.rows || 24 }, current.abort.signal);
        if (typeof result.sessionId !== 'string' || !result.sessionId) throw new Error('Invalid terminal session response.');
        current.sessionId = result.sessionId;
        if (current.disposed || disposed) { await closeSession(result.sessionId); return; }
        current.subscriptions.push(terminal.onData(data => {
          if (current.disposed) return;
          const bytes = Array.from(new TextEncoder().encode(data));
          // Preserve keystroke order across network backpressure; xterm owns IME composition.
          current.input = current.input.then(() => current.disposed ? undefined : terminalOperation(current, 'input', { bytes })).catch(fail);
        }));
        if (terminal.onResize) current.subscriptions.push(terminal.onResize(size => { if (!current.disposed) void terminalOperation(current, 'resize', size).catch(fail); }));
        if (typeof ResizeObserver !== 'undefined' && terminal.resize) {
          current.observer = new ResizeObserver(entries => {
            const rect = entries[0]?.contentRect;
            if (!rect || rect.width < 20 || rect.height < 20 || current.disposed) return;
            const cols = Math.max(2, Math.floor(rect.width / 9)); const rows = Math.max(1, Math.floor(rect.height / 18));
            if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows);
          });
          current.observer.observe(element);
        }
        update({ terminalStatus: 'running' }); terminal.focus(); void poll(current);
      } catch (error) {
        if (!current.disposed) { await closeTerminal(); fail(error); update({ terminalStatus: 'failed' }); throw error; }
      }
    },
    closeTerminal,
    async dispose() {
      if (disposed) return;
      disposed = true; generation++; abort.abort(); listeners.clear();
      await closeTerminal();
    },
  };
  return api;
}

/** One component tree is composed for dsh and WebView; hidden tabs keep session state. */
export function createWorkspace(React, { transport, host = {}, BotWorkbench, settings = createSharedSettings(React, transport, host) }) {
  const h = React.createElement;
  const TaskInspector = createTaskInspector(React, transport);
  return function Workspace() {
    const preferenceState = settings.usePreferences();
    const preferences = preferenceState.preferences;
    const ref = React.useRef(null);
    if (!ref.current) ref.current = createWorkspaceController(transport);
    const controller = ref.current;
    const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const terminalElement = React.useRef(null);
    const run = action => void Promise.resolve().then(action).catch(controller.reportError);
    React.useEffect(() => { run(() => controller.loadProjects()); return () => { void controller.dispose(); }; }, []);
    React.useEffect(() => {
      if (!preferenceState.loaded) return;
      controller.setTab(preferences.terminalOpen ? 'terminal' : preferenceWorkspaceTab(preferences.inspectorTab));
      if (preferences.lastProjectId && !controller.getSnapshot().candidateId) controller.chooseProject(preferences.lastProjectId);
    }, [preferenceState.loaded, preferences.inspectorTab, preferences.lastProjectId, preferences.terminalOpen]);
    const selectTab = tab => { controller.setTab(tab); const inspectorTab = workspacePreferenceTab(tab); settings.controller.set({ ...(inspectorTab ? { inspectorTab } : {}), terminalOpen: tab === 'terminal' }); };
    const openProject = async id => { await controller.openProject(id); settings.controller.set({ lastProjectId: id }); };
    const candidate = state.projects.find(project => project.id === state.candidateId);
    const selected = state.projects.find(project => project.id === state.projectId);
    const parentPath = state.filePath.split('/').slice(0, -1).join('/');
    return h('main', { className: 'client-workspace' },
      h(settings.Theme),
      h('style', null, `
        .client-workspace{position:relative;display:flex;flex-direction:column;height:100dvh;min-height:0;background:Canvas;color:CanvasText;font:14px system-ui,sans-serif}
        .client-workspace>header{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid color-mix(in srgb,currentColor 20%,transparent)}
        .client-workspace nav{display:flex;gap:6px}.client-workspace button,.client-workspace select{font:inherit;color:inherit;background:Canvas;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:6px;padding:6px 10px}
        .client-workspace button[aria-selected=true]{background:color-mix(in srgb,currentColor 13%,Canvas)}.client-workspace button:disabled{opacity:.5}
        .client-workspace>[role=tabpanel]{flex:1;min-height:0;overflow:auto}.client-workspace [hidden]{display:none!important}
        .client-workspace .workspace-tools{display:flex;gap:8px;align-items:center;padding:12px;flex-wrap:wrap}.client-workspace .workspace-split{display:grid;grid-template-columns:minmax(180px,28%) minmax(0,1fr);height:calc(100% - 55px)}
        .client-workspace .workspace-file-list{list-style:none;padding:10px;margin:0;overflow:auto;border-right:1px solid color-mix(in srgb,currentColor 20%,transparent)}.client-workspace .workspace-file-list button{display:block;width:100%;text-align:left;border:0}
        .client-workspace pre{padding:16px;margin:0;white-space:pre-wrap;overflow:auto;overflow-wrap:anywhere;tab-size:2;font:13px ui-monospace,monospace}.client-workspace .workspace-terminal{height:calc(100% - 60px);min-height:160px;background:#101010;padding:8px}
        .client-workspace .workspace-settings{padding:20px;max-width:680px}.client-workspace .workspace-settings label{display:flex;align-items:center;gap:12px;margin:12px 0}.client-workspace .workspace-notice{padding:8px 16px;margin:0}.client-workspace .dsh-bots{height:100%;padding-top:10px}.client-workspace .dsh-bots .bots-chat-workspace{height:100%;max-height:100%}
        @media(max-width:620px){.client-workspace .workspace-split{grid-template-columns:1fr;grid-template-rows:35% 65%}}
      `),
      h('header', null,
        h('nav', { role: 'tablist', 'aria-label': 'Workspace views' }, ...[['bots','Bots'],['files','Files'],['git','Git'],['terminal','Terminal'],['tasks','Tasks'],['activity','Activity'],['settings','Settings']].map(([id,label]) =>
          h('button', { key:id, type:'button', role:'tab', id:'workspace-tab-'+id, 'aria-controls':'workspace-panel-'+id, 'aria-selected':state.tab===id, onClick:()=>selectTab(id) }, label))),
        h('label', null, 'Project ', h('select', { 'aria-label':'Project', value:state.candidateId, onChange:event=>controller.chooseProject(event.target.value) },
          h('option', { value:'' }, 'Choose a project'), ...state.projects.map(project=>h('option', { key:project.id, value:project.id }, project.name+(project.status==='ready'?'':' · requires validation'))))),
        candidate?.status==='pending' && h('button', { type:'button', onClick:()=>run(()=>controller.validateProject(candidate.id)) }, 'Validate project'),
        h('button', { type:'button', disabled:candidate?.status!=='ready', onClick:()=>run(()=>openProject(candidate.id)) }, 'Open project'),
        h('button', { type:'button', onClick:()=>run(()=>controller.loadProjects()) }, 'Refresh projects')),
      state.error && h('p', { role:'alert', className:'workspace-notice' }, state.error),
      ...['bots','files','git','terminal','tasks','activity','settings'].map(tab=>h('section', { key:tab, role:'tabpanel', id:'workspace-panel-'+tab, 'aria-labelledby':'workspace-tab-'+tab, hidden:state.tab!==tab },
        tab==='bots' ? h(BotWorkbench) : tab==='settings' ? h(settings.SettingsPanel) : tab==='activity' ? h(settings.ActivityPanel) : tab==='tasks' ? h(TaskInspector) : tab==='files' ? h(React.Fragment, null,
          h('div', { className:'workspace-tools' }, h('strong', null, selected?.name ?? 'Open a project to browse files'),
            selected && h('button', { type:'button', onClick:()=>run(()=>controller.listFiles(state.filePath)) }, 'Refresh files'),
            state.filePath && h('button', { type:'button', onClick:()=>run(()=>controller.listFiles(parentPath)) }, 'Parent directory'), h('span', null, state.filePath || '/')),
          h('div', { className:'workspace-split' }, h('ul', { className:'workspace-file-list', 'aria-label':'Project files' },
            ...state.files.map(file=>h('li', { key:file.path }, h('button', { type:'button', onClick:()=>run(()=>file.type==='directory'?controller.listFiles(file.path):controller.preview(file.path)) }, (file.type==='directory'?'▸ ':'')+file.name))),
            state.nextCursor && h('li', null, h('button', { type:'button', onClick:()=>run(()=>controller.listFiles(state.filePath,state.nextCursor)) }, 'Load more files'))),
            h('article', null, state.preview && h('strong', { className:'workspace-notice' }, state.preview.path), h('pre', { 'aria-label':'File preview' }, state.preview?.text ?? 'Select a file to preview.'), state.preview?.truncated && h('p', { role:'status' }, 'Preview truncated.')))) : tab==='git' ? h(React.Fragment, null,
          h('div', { className:'workspace-tools' }, h('strong', null, selected?.name ?? 'Open a project to inspect Git'),
            h('button', { type:'button', disabled:!selected, onClick:()=>run(()=>controller.gitStatus()) }, 'Refresh changes'),
            h('button', { type:'button', disabled:!selected, onClick:()=>run(()=>controller.gitDiff()) }, 'Show working diff')),
          h('div', { className:'workspace-split' }, h('div', null, h('pre', { 'aria-label':'Git status' }, state.git?.text ?? ''),
            h('ul', { className:'workspace-file-list' }, ...(state.git?.changes??[]).map(change=>h('li', { key:change.path }, h('button', { type:'button', onClick:()=>run(()=>controller.gitDiff(change.path)) }, change.status+' '+change.path))))),
            h('article', null, h('pre', { 'aria-label':'Git diff' }, state.diff?.text ?? 'Choose a change to inspect its diff.'), state.diff?.truncated && h('p', { role:'status' }, 'Diff truncated.')))) : h(React.Fragment, null,
          h('div', { className:'workspace-tools' }, h('strong', null, selected?.name ?? 'Open a project to start a terminal'),
            h('button', { type:'button', disabled:!selected || ['opening','running'].includes(state.terminalStatus), onClick:()=>run(()=>controller.openTerminal(terminalElement.current,host.terminalFactory)) }, 'Open terminal'),
            h('button', { type:'button', disabled:state.terminalStatus==='idle', onClick:()=>run(()=>controller.closeTerminal()) }, 'Close terminal'),
            h('span', { role:'status' }, state.terminalStatus)),
          h('div', { className:'workspace-terminal', style:{height:preferences.terminalHeight+'px'}, ref:terminalElement, 'aria-label':'Project terminal' })))));
  };
}
