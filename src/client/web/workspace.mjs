import { createTerminalManager } from './terminals.mjs';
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
    preview: null, git: null, diff: null, error: '', terminalStatus: 'idle', terminalTabs: [], activeTerminalId: '', registrationOpen: false, registrationRoot: '', projectActionPending: false, projectConflict: null, botInventoryRevision: 0 };
  const listeners = new Set();
  const abort = new AbortController();
  let disposed = false;
  let generation = 0;
  let closing;
  const terminalOperations = new Set();
  const trackTerminal = operation => {
    const pending = Promise.resolve(operation); terminalOperations.add(pending);
    void pending.finally(() => terminalOperations.delete(pending)).catch(() => {});
    return pending;
  };
  const update = patch => { if (!disposed) { snapshot = { ...snapshot, ...patch }; for (const listener of listeners) listener(); } };
  async function request(path, body, signal = abort.signal) {
    const response = await transport.request(path, { signal, ...(body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) });
    if (!response.ok) {
      let detail;
      try { detail = await response.json(); } catch { /* status remains available */ }
      const error = new Error(typeof detail?.error === 'string' ? detail.error : `Workspace request failed (${response.status}).`);
      error.status = response.status; error.code = detail?.code;
      throw error;
    }
    return response.status === 204 ? {} : response.json();
  }
  const fail = error => { if (!disposed && error?.name !== 'AbortError') update({ error: error.message ?? String(error) }); };
  const projectPath = (id = snapshot.projectId) => {
    if (!id) throw new Error('Select and open a validated project first.');
    return '/api/workspace/projects/' + encode(id);
  };
  const terminals = createTerminalManager(transport, { onError: fail });
  terminals.subscribe(() => {
    const state = terminals.getSnapshot();
    const active = state.tabs.find(tab => tab.id === state.activeId);
    update({ terminalTabs: state.tabs, activeTerminalId: state.activeId, terminalStatus: active?.status ?? 'idle' });
  });
  const terminalProject = () => {
    const project = snapshot.projects.find(item => item.id === snapshot.projectId && item.status === 'ready');
    if (!project) throw new Error('Open a validated project before creating a shell.');
    return project;
  };
  const api = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setTab(tab) { if (tabs.has(tab)) { update({ tab }); if (tab === 'terminal') terminals.focus(); } },
    chooseProject(candidateId) { update({ candidateId, projectConflict: null }); },
    showRegistration(open = true) { update({ registrationOpen: open, registrationRoot: '', error: '' }); },
    setRegistrationRoot(registrationRoot) { update({ registrationRoot }); },
    dismissProjectConflict() { update({ projectConflict: null }); },
    async registerProject(root) {
      if (typeof root !== 'string' || root.length > 4096 || root.includes('\0') || !(/^[\/]/.test(root) || /^[A-Za-z]:[\\/]/.test(root))) throw new Error('Enter an absolute Git folder path.');
      if (snapshot.projectActionPending) throw new Error('A project action is pending.');
      update({ projectActionPending: true });
      try {
        const result = await request('/api/workspace/projects/register', { root });
        if (!result.project?.id || result.project.status !== 'ready') throw new Error('Project validation did not return a ready checkout.');
        update({ projects: [...snapshot.projects.filter(project => project.id !== result.project.id), result.project], candidateId: result.project.id, registrationOpen: false, registrationRoot: '', error: '' });
        return result.project;
      } finally { update({ projectActionPending: false }); }
    },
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
    async openProject(id, conversationId) {
      if (snapshot.projects.find(project => project.id === id)?.status !== 'ready') throw new Error('Project requires explicit validation.');
      const turn = ++generation;
      update({ projectConflict: null });
      try { await request(projectPath(id) + '/open', conversationId ? { conversationId } : {}); }
      catch (error) {
        if (generation === turn && error.status === 409 && error.code === 'conversation_project_conflict' && conversationId) update({ projectConflict: { projectId: id, conversationId, message: error.message } });
        throw error;
      }
      if (disposed || generation !== turn) return;
      update({ projectId: id, candidateId: id, files: [], filePath: '', nextCursor: null, preview: null, git: null, diff: null, error: '' });
      try { await api.listFiles(''); } catch (error) { fail(error); }
    },
    async newProjectConversation() {
      const conflict = snapshot.projectConflict;
      if (!conflict) throw new Error('Choose a project conflict before creating a new conversation.');
      if (snapshot.projectActionPending) throw new Error('A project action is pending.');
      update({ projectActionPending: true });
      try {
        const result = await request(projectPath(conflict.projectId) + '/conversations', {});
        if (!result.bot?.id || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(result.conversationId ?? '') || result.project?.id !== conflict.projectId) throw new Error('Invalid project conversation response.');
        await api.openProject(conflict.projectId, result.conversationId);
        update({ botInventoryRevision: snapshot.botInventoryRevision + 1, projectConflict: null });
        return result;
      } finally { update({ projectActionPending: false }); }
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
    /** Explicit new-shell action; its project identity never follows later selection. */
    newTerminal() { return terminals.add(terminalProject()); },
    attachTerminal(id, element, factory) { return trackTerminal(terminals.attach(id, element, factory)); },
    openTerminal(element, factory) { return trackTerminal(terminals.open(terminalProject(), element, factory)); },
    selectTerminal(id) { terminals.select(id); },
    closeTerminal(id) { return trackTerminal(terminals.close(id)); },
    dispose() {
      if (closing) return closing;
      disposed = true; generation++; abort.abort(); listeners.clear();
      // Pending opens may reveal a session ID only after unmount. Keep the
      // transport alive until their late-session cleanup also settles.
      closing = Promise.allSettled([terminals.dispose(), ...terminalOperations]).then(() => {});
      return closing;
    },
  };
  return api;
}

/** One component tree is composed for dsh and WebView; hidden tabs keep session state. */
export function createWorkspace(React, { transport, host = {}, BotWorkbench, settings = createSharedSettings(React, transport, host) }) {
  const h = React.createElement;
  const TaskInspector = createTaskInspector(React, transport);
  const controllers = new Set();
  let closing;
  function TerminalPane({ tab, active, height, controller }) {
    const element = React.useRef(null);
    React.useEffect(() => {
      void controller.attachTerminal(tab.id, element.current, host.terminalFactory).catch(controller.reportError);
      // The manager owns lifecycle. Hiding/reselecting a panel is not a close.
    }, [tab.id, controller]);
    return h('div', { role: 'tabpanel', id: 'shell-panel-' + tab.id, 'aria-labelledby': 'shell-tab-' + tab.id, hidden: !active, style: { height: '100%' } },
      tab.error && h('p', { role: 'alert' }, tab.error),
      h('div', { ref: element, style: { height: height + 'px', minHeight: '120px' }, 'aria-label': tab.label + ' terminal' }));
  }
  const Workspace = function Workspace() {
    const preferenceState = settings.usePreferences();
    const preferences = preferenceState.preferences;
    const ref = React.useRef(null);
    if (!ref.current) { ref.current = createWorkspaceController(transport); controllers.add(ref.current); }
    const controller = ref.current;
    const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const rootRef = React.useRef(null);
    const run = action => void Promise.resolve().then(action).catch(controller.reportError);
    React.useEffect(() => { run(() => controller.loadProjects()); return () => { void controller.dispose().finally(() => controllers.delete(controller)).catch(() => {}); }; }, []);
    React.useEffect(() => {
      if (!preferenceState.loaded) return;
      controller.setTab(preferences.terminalOpen ? 'terminal' : preferenceWorkspaceTab(preferences.inspectorTab));
      if (preferences.lastProjectId && !controller.getSnapshot().candidateId) controller.chooseProject(preferences.lastProjectId);
    }, [preferenceState.loaded, preferences.inspectorTab, preferences.lastProjectId, preferences.terminalOpen]);
    const selectTab = tab => { controller.setTab(tab); const inspectorTab = workspacePreferenceTab(tab); settings.controller.set({ ...(inspectorTab ? { inspectorTab } : {}), terminalOpen: tab === 'terminal' }); };
    const openProject = async id => { await controller.openProject(id, settings.controller.getSnapshot().preferences.lastConversationId); settings.controller.set({ lastProjectId: id }); };
    const newConversation = async () => { const created = await controller.newProjectConversation(); settings.controller.set({ lastProjectId: created.project.id, lastConversationId: created.conversationId }); };
    const chooseFolder = async () => { const selected = await host.chooseProject?.(); if (selected) controller.setRegistrationRoot(typeof selected === 'string' ? selected : selected.root); };
    const candidate = state.projects.find(project => project.id === state.candidateId);
    const selected = state.projects.find(project => project.id === state.projectId);
    const parentPath = state.filePath.split('/').slice(0, -1).join('/');
    return h('main', { className: 'client-workspace', ref: rootRef },
      h(settings.Theme, { rootRef }),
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
        h('button', { type:'button', onClick:()=>controller.showRegistration() }, 'Add project'),
        h('button', { type:'button', onClick:()=>run(()=>controller.loadProjects()) }, 'Refresh projects')),
      state.error && h('p', { role:'alert', className:'workspace-notice' }, state.error),
      state.projectConflict && h('aside', { className:'workspace-notice', 'aria-label':'Conversation project conflict' },
        h('p', null, state.projectConflict.message),
        h('button', { type:'button', disabled:state.projectActionPending, onClick:()=>run(newConversation) }, 'New conversation for this project'),
        h('button', { type:'button', disabled:state.projectActionPending, onClick:()=>controller.dismissProjectConflict() }, 'Keep current conversation')),
      state.registrationOpen && h('dialog', { 'aria-label':'Add project', ref:element=>{if(element&&!element.open)element.showModal();}, onCancel:event=>{event.preventDefault();if(!state.projectActionPending)controller.showRegistration(false);} },
        h('form', { onSubmit:event=>{event.preventDefault();run(()=>controller.registerProject(state.registrationRoot));} },
          h('h2', null, 'Add Git project'), h('p', null, 'Choose the existing Git folder you want this profile to use.'),
          h('label', null, 'Absolute Git folder ', h('input', { name:'root', required:true, maxLength:4096, autoFocus:true, value:state.registrationRoot, disabled:state.projectActionPending, onChange:event=>controller.setRegistrationRoot(event.target.value), placeholder:'/Users/you/project' })),
          host.chooseProject && h('button', { type:'button', disabled:state.projectActionPending, onClick:()=>run(chooseFolder) }, 'Choose folder'),
          state.error && h('p', { role:'alert' }, state.error),
          h('button', { type:'submit', disabled:state.projectActionPending }, state.projectActionPending?'Validating…':'Validate and add project'),
          h('button', { type:'button', disabled:state.projectActionPending, onClick:()=>controller.showRegistration(false) }, 'Cancel'))),
      ...['bots','files','git','terminal','tasks','activity','settings'].map(tab=>h('section', { key:tab, role:'tabpanel', id:'workspace-panel-'+tab, 'aria-labelledby':'workspace-tab-'+tab, hidden:state.tab!==tab },
        tab==='bots' ? h(BotWorkbench, { inventoryRevision: state.botInventoryRevision }) : tab==='settings' ? h(settings.SettingsPanel) : tab==='activity' ? h(settings.ActivityPanel) : tab==='tasks' ? h(TaskInspector) : tab==='files' ? h(React.Fragment, null,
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
          h('div', { className:'workspace-tools' },
            h('button', { type:'button', disabled:!selected || state.terminalTabs.length >= 12, onClick:()=>run(()=>controller.newTerminal()) }, selected ? 'New shell in ' + selected.name : 'Open a project to start a shell'),
            h('span', { role:'status' }, state.terminalTabs.length + ' / 12 shell tabs')),
          h('nav', { role:'tablist', 'aria-label':'Shell tabs' }, ...state.terminalTabs.map(shell => h('span', { key:shell.id },
            h('button', { type:'button', role:'tab', id:'shell-tab-'+shell.id, 'aria-controls':'shell-panel-'+shell.id, 'aria-selected':shell.id===state.activeTerminalId, onClick:()=>controller.selectTerminal(shell.id) }, shell.label + ' · ' + shell.status),
            h('button', { type:'button', 'aria-label':'Close '+shell.label, onClick:()=>run(()=>controller.closeTerminal(shell.id)) }, '×')))),
          h('p', { className:'workspace-notice' }, 'Shells keep running across tabs and projects. Closing this window closes its shells.'),
          h('div', { className:'workspace-terminal', style:{height:preferences.terminalHeight+'px'}, 'aria-label':'Project terminal' },
            ...state.terminalTabs.map(shell => h(TerminalPane, { key:shell.id, tab:shell, active:shell.id===state.activeTerminalId, height:preferences.terminalHeight, controller })))))));

  };
  Workspace.dispose = () => closing ??= Promise.allSettled([...controllers].map(controller => controller.dispose())).then(() => { controllers.clear(); });
  return Workspace;
}
