import { createInspectorController } from './inspector.mjs';
/** One canonical preference record; no browser storage owns persisted UI settings. */
export const preferenceDefaults = Object.freeze({ version: 1, theme: 'system', sidebarCollapsed: false,
  audio: false, notifications: false, inspector: true, inspectorTab: 'details', sidebarWidth: 288,
  inspectorWidth: 320, lastProjectId: null, lastConversationId: null, terminalHeight: 320, terminalOpen: false });
const allowed = new Set(Object.keys(preferenceDefaults));
const inspectorTabs = ['details', 'activity', 'files', 'changes', 'tasks', 'settings'];
export function preferenceWorkspaceTab(tab) { return { details:'bots', activity:'activity', files:'files', changes:'git', tasks:'tasks', settings:'settings' }[tab] ?? 'bots'; }
export function workspacePreferenceTab(tab) { return { bots:'details', activity:'activity', files:'files', git:'changes', tasks:'tasks', settings:'settings' }[tab] ?? null; }
function normalized(value) {
  const result = { ...preferenceDefaults };
  for (const key of Object.keys(result)) if (value?.[key] !== undefined) result[key] = value[key];
  return result;
}
export function createPreferencesController(transport, host = {}) {
  let state = { preferences: { ...preferenceDefaults }, loaded: false, saving: false, error: '', audioReady: false,
    notificationPermission: host.getNotificationPermission?.() ?? globalThis.Notification?.permission ?? 'default' };
  const listeners = new Set();
  const pending = new Map(); let sequence = 0; let writeEpoch = 0; let saving = null; let loading = null; let timer;
  let audio = null; let audioArmed = false;
  const update = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const overlay = value => ({ ...normalized(value), ...Object.fromEntries([...pending].map(([key,item])=>[key,item.value])) });
  async function request(value) {
    const response = await transport.request('/api/workspace/preferences', { signal: AbortSignal.timeout(8000),
      ...(value === undefined ? {} : { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value) }) });
    if (!response.ok) throw new Error(`Could not synchronize settings (${response.status}).`);
    return response.json();
  }
  const fail = error => { update({ error:error.message ?? String(error) }); };
  const api = {
    getSnapshot:()=>state,
    subscribe(listener) { listeners.add(listener);return ()=>listeners.delete(listener); },
    async load() {
      if (loading) return loading;
      const epoch=writeEpoch;
      loading=request().then(value=>{if(epoch===writeEpoch)update({preferences:overlay(value),loaded:true,error:''});}).catch(error=>{fail(error);throw error;}).finally(()=>{loading=null;});
      return loading;
    },
    set(patch) {
      if (Object.keys(patch).some(key=>!allowed.has(key) || key==='version')) throw new Error('Unknown UI preference.');
      for (const [key,value] of Object.entries(patch)) pending.set(key,{value,sequence:++sequence});
      update({preferences:{...state.preferences,...patch},error:''});
      if(patch.audio===false) {audioArmed=false;const closing=audio;audio=null;void closing?.close();update({audioReady:false});}
      clearTimeout(timer);timer=setTimeout(()=>void api.flush().catch(()=>{}),150);
    },
    async flush() {
      clearTimeout(timer);
      if (saving) { await saving; if(pending.size) return api.flush();return; }
      if (!pending.size) return;
      saving=(async()=>{
        update({saving:true});
        while(pending.size) {
          const changes=new Map(pending);
          // The server merges this actual field patch under its Store writer lock.
          const next={version:1,...Object.fromEntries([...changes].map(([key,item])=>[key,item.value]))};
          const saved=await request(next);writeEpoch++;
          for(const [key,item] of changes) if(pending.get(key)?.sequence===item.sequence) pending.delete(key);
          update({preferences:overlay(saved),loaded:true,error:''});
        }
      })().catch(error=>{fail(error);throw error;}).finally(()=>{saving=null;update({saving:false});});
      return saving;
    },
    async enableAudio() {
      // Called directly by a user gesture; never initialize/resume WebAudio on load.
      if (!host.playSound) {
        const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        if (!Audio) throw new Error('Audio is unavailable in this host.');
        audio ??= new Audio();await audio.resume();
      }
      audioArmed=true;api.set({audio:true});update({audioReady:true});
    },
    async requestNotifications() {
      const permission=host.requestNotificationPermission ? await host.requestNotificationPermission()
        : globalThis.Notification ? await Notification.requestPermission() : 'unsupported';
      update({notificationPermission:permission});
      if(permission==='granted') api.set({notifications:true});
      else if(permission==='unsupported') throw new Error('System notifications are unavailable in this host.');
    },
    async completed({title,body}) {
      if(state.preferences.audio && audioArmed) {
        if(host.playSound) await host.playSound();
        else if(audio?.state==='running') { const oscillator=audio.createOscillator();const gain=audio.createGain();oscillator.connect(gain);gain.connect(audio.destination);gain.gain.setValueAtTime(0.06,audio.currentTime);gain.gain.exponentialRampToValueAtTime(0.001,audio.currentTime+0.12);oscillator.frequency.value=660;oscillator.start();oscillator.stop(audio.currentTime+0.12); }
      }
      if(state.preferences.notifications && state.notificationPermission==='granted') {
        const notice={title:String(title).slice(0,120),body:String(body).slice(0,240)};
        if(host.notify) await host.notify(notice);
        else if(globalThis.Notification) new Notification(notice.title,{body:notice.body});
      }
    },
    reportError:fail,
    async release() { clearTimeout(timer);if(pending.size) await api.flush().catch(()=>{});audioArmed=false;const closing=audio;audio=null;if(closing)await closing.close();update({audioReady:false}); },
    async dispose() { await api.release();listeners.clear();audioArmed=false;if(audio) await audio.close();audio=null; },
  };
  return api;
}

export function createSharedSettings(React, transport, host = {}) {
  const controller=createPreferencesController(transport,host);const h=React.createElement;
  let attached=0;let cleanup;
  function attach() {
    if(++attached===1) {
      void controller.load().catch(()=>{});
      const refresh=()=>void controller.load().catch(()=>{});
      const online=()=>void controller.flush().then(refresh).catch(()=>{});
      const timer=setInterval(refresh,5000);
      if(typeof window!=='undefined') {window.addEventListener('focus',refresh);window.addEventListener('online',online);}
      cleanup=()=>{clearInterval(timer);if(typeof window!=='undefined'){window.removeEventListener('focus',refresh);window.removeEventListener('online',online);}void controller.release();};
    }
    return ()=>{if(--attached===0)cleanup?.();};
  }
  function usePreferences() {
    const state=React.useSyncExternalStore(controller.subscribe,controller.getSnapshot);
    React.useEffect(attach,[]);
    return state;
  }
  function SettingsPanel() {
    const state=usePreferences();const p=state.preferences;
    const [harnesses,setHarnesses]=React.useState([]); const [github,setGithub]=React.useState(null); const [providers,setProviders]=React.useState([]);
    const [provider,setProvider]=React.useState('openai'); const [key,setKey]=React.useState(''); const [model,setModel]=React.useState(''); const [integrationError,setIntegrationError]=React.useState(''); const [busy,setBusy]=React.useState(false);
    const loadIntegrations=React.useCallback(async()=>{ try { const [h,g,pv]=await Promise.all([transport.request('/api/integrations/harnesses'),transport.request('/api/integrations/github'),transport.request('/api/integrations/providers')]); if(!h.ok||!g.ok||!pv.ok) throw new Error('无法加载集成状态。'); setHarnesses((await h.json()).harnesses??[]); setGithub(await g.json()); setProviders((await pv.json()).providers??[]); } catch(error) { setIntegrationError(error.message??String(error)); } },[]);
    React.useEffect(()=>{void loadIntegrations();},[loadIntegrations]);
    const saveProvider=async event=>{event.preventDefault();if(!key.trim())return;setBusy(true);setIntegrationError('');try{const response=await transport.request('/api/integrations/providers',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,key,model:model||undefined})});if(!response.ok)throw new Error('API Key 保存失败。');setKey('');setModel('');await loadIntegrations();}catch(error){setIntegrationError(error.message??String(error));}finally{setBusy(false);}};
    const loginGithub=async()=>{setBusy(true);try{const response=await transport.request('/api/integrations/github/login',{method:'POST'});if(!response.ok)throw new Error('无法启动 GitHub 登录。');}catch(error){setIntegrationError(error.message??String(error));}finally{setBusy(false);}};
    const run=action=>void Promise.resolve().then(action).catch(controller.reportError);
    const checkbox=(key,label)=>h('label',null,h('input',{type:'checkbox',checked:p[key],onChange:event=>controller.set({[key]:event.target.checked})}),label);
    const range=(key,label,min,max)=>h('label',null,label+' '+Math.round(p[key])+'px',h('input',{type:'range',min,max,value:p[key],onChange:event=>controller.set({[key]:Number(event.target.value)})}));
    return h('section',{className:'workspace-settings','aria-label':'Settings'},h('h2',null,'Settings'),
      h('p',null,'These settings follow the active profile in both hosts.'),
      state.error&&h('p',{role:'alert'},state.error),state.saving&&h('p',{role:'status'},'Saving settings…'),
      h('label',null,'Theme ',h('select',{value:p.theme,onChange:event=>controller.set({theme:event.target.value})},...['system','light','dark'].map(theme=>h('option',{key:theme,value:theme},theme)))),
      h('label',null,h('input',{type:'checkbox',checked:p.audio,onChange:event=>{if(event.target.checked)void controller.enableAudio().catch(controller.reportError);else controller.set({audio:false});}}),'Completion sound'),
      p.audio&&!state.audioReady&&h('button',{type:'button',onClick:()=>void controller.enableAudio().catch(controller.reportError)},'Enable sound in this window'),
      checkbox('notifications','Completion notifications'),
      h('button',{type:'button',onClick:()=>void controller.requestNotifications().catch(controller.reportError)},'Request notification permission'),
      h('p',{role:'status'},'Notification permission: '+state.notificationPermission),
      checkbox('sidebarCollapsed','Compact Bot sidebar'),checkbox('inspector','Show Bot inspector'),
      h('label',null,'Inspector view ',h('select',{value:p.inspectorTab,onChange:event=>controller.set({inspectorTab:event.target.value})},...inspectorTabs.map(tab=>h('option',{key:tab,value:tab},tab)))),
      range('sidebarWidth','Sidebar width',80,328),range('inspectorWidth','Inspector width',224,600),range('terminalHeight','Terminal height',120,1000),
      h('section',{className:'workspace-settings-card','aria-label':'Harnesses'},h('h3',null,'Harnesses'),h('p',null,'本机已发现的 Harness 可用于 Bot 运行时切换。'),h('ul',null,...harnesses.map(item=>h('li',{key:item.id},item.label+' · '+(item.available?'可用':'未安装')))),h('button',{type:'button',onClick:()=>void loadIntegrations()},'重新扫描')),
      h('section',{className:'workspace-settings-card','aria-label':'GitHub'},h('h3',null,'GitHub'),h('p',{role:'status'},github?.authenticated?'已登录'+(github.login?' · '+github.login:''):'未登录'),h('button',{type:'button',disabled:busy,onClick:loginGithub},'登录 GitHub')),
      h('section',{className:'workspace-settings-card','aria-label':'Provider API keys'},h('h3',null,'Provider / API Key'),integrationError&&h('p',{role:'alert'},integrationError),h('ul',null,...providers.map(item=>h('li',{key:item.provider},item.provider+' · '+item.masked+(item.model?' · '+item.model:'')))),h('form',{onSubmit:saveProvider},h('label',null,'Provider ',h('input',{value:provider,onChange:event=>setProvider(event.target.value),pattern:'[a-z][a-z0-9_-]{0,31}',required:true})),h('label',null,'Model ',h('input',{value:model,onChange:event=>setModel(event.target.value)})),h('label',null,'API Key ',h('input',{type:'password',value:key,onChange:event=>setKey(event.target.value),required:true,autoComplete:'new-password'})),h('button',{type:'submit',disabled:busy},busy?'保存中…':'保存 API Key'))),
      h('button',{type:'button',onClick:()=>run(()=>controller.flush())},'Save settings'));
  }
  function ActivityPanel() {
    const ref=React.useRef(null);if(!ref.current)ref.current=createInspectorController(transport);
    const activity=ref.current;const snapshot=React.useSyncExternalStore(activity.subscribe,activity.getSnapshot);
    React.useEffect(()=>{const refresh=()=>void activity.loadTasks().catch(activity.reportError);refresh();const poll=setInterval(refresh,3000);return()=>{clearInterval(poll);activity.dispose();};},[]);
    return h('section',{'aria-label':'Task activity'},h('h2',null,'Task activity'),
      snapshot.error&&h('p',{role:'alert'},snapshot.error),
      h('button',{type:'button',onClick:()=>void activity.loadTasks().catch(activity.reportError)},'Refresh activity'),
      h('ol',null,...snapshot.tasks.map(task=>h('li',{key:task.id},h('strong',null,task.title),h('p',null,task.state+(task.outcome?' · '+task.outcome:'')),h('time',{dateTime:task.createdAt},task.createdAt)))));
  }
  function Theme({ rootRef }) {
    const {preferences:p}=usePreferences();
    React.useEffect(()=>{
      const root=rootRef.current;if(!root)return;
      const media=globalThis.matchMedia?.('(prefers-color-scheme: dark)');
      const apply=()=>{
        const dark=p.theme==='dark'||(p.theme==='system'&&media?.matches);
        root.dataset.clientTheme=dark?'dark':'light';root.style.colorScheme=dark?'dark':'light';
        host.applyTheme?.(p.theme);
      };apply();media?.addEventListener?.('change',apply);return()=>media?.removeEventListener?.('change',apply);
    },[p.theme,rootRef]);
    return null;
  }
  return {controller,usePreferences,SettingsPanel,ActivityPanel,Theme};
}
