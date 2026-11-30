import { expect,it } from 'vitest';
import { pathToFileURL } from 'node:url';
const load=()=>import(pathToFileURL(process.cwd()+'/src/client/web/settings.mjs').href);
it('keeps transient slider edits across slow loads and refreshes values saved by another host',async()=>{
 const {createPreferencesController}=await load();let saved:any={version:1,theme:'system',sidebarCollapsed:false};let slow=true;let release:((r:Response)=>void)|undefined;
 const transport={async request(_path:string,init?:RequestInit){if(init?.method==='POST'){saved={...saved,...JSON.parse(String(init.body))};return Response.json(saved);}if(slow){slow=false;return new Promise<Response>(resolve=>{release=resolve;});}return Response.json(saved);}};
 const a=createPreferencesController(transport);const pending=a.load();a.set({sidebarWidth:310});await a.flush();release!(Response.json({...saved,sidebarWidth:200}));await pending;
 expect(a.getSnapshot().preferences.sidebarWidth).toBe(310);await a.flush();expect(saved.sidebarWidth).toBe(310);
 const b=createPreferencesController(transport);await b.load();b.set({notifications:true});await b.flush();await a.load();expect(a.getSnapshot().preferences.notifications).toBe(true);expect(a.getSnapshot().preferences.sidebarWidth).toBe(310);await a.release();await b.release();
});
it('requests notification permission and initializes audio only on explicit user actions',async()=>{
 const {createPreferencesController}=await load();let permissions=0;let sounds=0;let notices=0;
 const preferences=createPreferencesController({request:async()=>Response.json({version:1,theme:'system',sidebarCollapsed:false})},{requestNotificationPermission:async()=>{permissions++;return 'granted';},playSound:()=>{sounds++;},notify:()=>{notices++;}});
 await preferences.load();preferences.set({audio:true,notifications:true});await preferences.completed({title:'Done',body:'Task'});expect(permissions).toBe(0);expect(sounds).toBe(0);expect(notices).toBe(0);
 await preferences.enableAudio();await preferences.requestNotifications();await preferences.completed({title:'Done',body:'Task'});expect(permissions).toBe(1);expect(sounds).toBe(1);expect(notices).toBe(1);await preferences.release();
});

it('maps native inspector views deliberately and renders shared controls without requesting authority',async()=>{
 const {createSharedSettings,preferenceWorkspaceTab,workspacePreferenceTab}=await load();
 expect(preferenceWorkspaceTab('changes')).toBe('git');expect(workspacePreferenceTab('git')).toBe('changes');
 expect(preferenceWorkspaceTab('activity')).toBe('activity');
 const React={createElement:(type:unknown,props:unknown,...children:unknown[])=>({type,props,children:children.flat()}),useEffect(){},useState:(initial:unknown)=>[initial,()=>{}],useSyncExternalStore:(_s:unknown,get:()=>unknown)=>get()};
 let calls=0;const shared=createSharedSettings(React,{request:async()=>{calls++;return Response.json({});}});
 const panel=shared.SettingsPanel();const text=JSON.stringify(panel);
 expect(text).toContain('Completion sound');expect(text).toContain('Completion notifications');expect(text).toContain('Sidebar width');expect(calls).toBe(0);
 await shared.controller.dispose();
});

it('sends only changed preference fields so concurrent hosts cannot overwrite unrelated settings',async()=>{
 const {createPreferencesController}=await load();let saved:any={version:1,theme:'system',sidebarCollapsed:false,audio:false,notifications:false};const writes:any[]=[];
 const transport={async request(_path:string,init?:RequestInit){if(init?.method==='POST'){const patch=JSON.parse(String(init.body));writes.push(patch);saved={...saved,...patch};}return Response.json(saved);}};
 const a=createPreferencesController(transport),b=createPreferencesController(transport);await Promise.all([a.load(),b.load()]);a.set({audio:true});b.set({notifications:true});
 await Promise.all([a.flush(),b.flush()]);expect(saved).toMatchObject({audio:true,notifications:true});expect(writes).toEqual([{version:1,audio:true},{version:1,notifications:true}]);
 await a.load();expect(a.getSnapshot().preferences.notifications).toBe(true);await a.release();await b.release();
});

it('scopes the same light theme to each shared root without changing host document attributes',async()=>{
 const {createSharedSettings}=await load();const {vi}=await import('vitest');
 const html={dataset:{hostTheme:'keep'},style:{colorScheme:'host'}};const body={setAttribute:vi.fn(),removeAttribute:vi.fn()};
 vi.stubGlobal('document',{documentElement:html,body});vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}));
 const effects:(()=>unknown)[]=[];const React={createElement(){},useEffect:(effect:()=>unknown)=>effects.push(effect),useSyncExternalStore:(_subscribe:unknown,get:()=>unknown)=>get()};
 try{
  const roots=[{dataset:{},style:{}},{dataset:{},style:{}}];
  for(const root of roots){const shared=createSharedSettings(React,{request:async()=>Response.json({version:1,theme:'light',sidebarCollapsed:false})});await shared.controller.load();shared.Theme({rootRef:{current:root}});effects.at(-1)!();}
  expect(roots).toEqual([{dataset:{clientTheme:'light'},style:{colorScheme:'light'}},{dataset:{clientTheme:'light'},style:{colorScheme:'light'}}]);
  expect(html).toEqual({dataset:{hostTheme:'keep'},style:{colorScheme:'host'}});expect(body.setAttribute).not.toHaveBeenCalled();expect(body.removeAttribute).not.toHaveBeenCalled();
 }finally{vi.unstubAllGlobals();}
});
