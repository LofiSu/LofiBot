import { expect, it, vi, afterEach } from 'vitest';
import { pathToFileURL } from 'node:url';
const load=()=>import(pathToFileURL(process.cwd()+'/src/client/web/drafts.mjs').href);
afterEach(()=>vi.useRealTimers());
function server(initial: string|null='old') {
 let revision: string|null=initial===null?null:'r1'; let text=initial; let number=1;
 const recovery: any[]=[]; const calls:any[]=[];
 return { calls,recovery, get text(){return text;}, transport:{ async request(path:string,init?:RequestInit) {
  const body=init?.body?JSON.parse(String(init.body)):null; calls.push({path,body});
  if(!body)return Response.json({draft:text===null?null:{text,revision},revision,recovery});
  if(path.endsWith('/clear')){const cleared=body.revision===revision;if(cleared){text=null;revision='r'+(++number);}return Response.json({cleared});}
  if(path.includes('/discard'))return Response.json({discarded:true});
  if(body.expectedRevision!==revision){const candidate={id:'recovery'+(++number),revision:'c'+number,text:body.text,expectedRevision:body.expectedRevision};recovery.push(candidate);return Response.json({status:'conflict',current:text===null?null:{text,revision},currentRevision:revision,candidate});}
  text=body.text;revision='r'+(++number);return Response.json({status:'saved',draft:{text,revision}});
 }}};
}
it('never lets a slow load overwrite typing and persists a recoverable conflict',async()=>{
 const {createDraftController}=await load();const backend=server();let release:((r:Response)=>void)|undefined;
 let first=true;const controller=createDraftController('bot:b',{request:(path:string,init?:RequestInit)=>{if(!init?.method&&first){first=false;return new Promise<Response>(resolve=>{release=resolve;});}return backend.transport.request(path,init);}});
 const loading=controller.load();controller.setText('  typed\n');release!(Response.json({draft:{text:'old',revision:'r1'},revision:'r1',recovery:[]}));await loading;
 await controller.flush();expect(controller.getSnapshot().text).toBe('  typed\n');expect(backend.text).toBe('old');expect(backend.recovery[0].text).toBe('  typed\n');
 expect(controller.getSnapshot().conflict).toBe(true);await controller.restore(backend.recovery[0]);expect(backend.text).toBe('  typed\n');controller.release();
});
it('settles saves before sending and clears only the exact submitted version',async()=>{
 const {createDraftController}=await load();const backend=server(null);const controller=createDraftController('team:t',backend.transport);await controller.load();controller.setText('  send me\n');
 const sent=await controller.prepareSend();expect(backend.text).toBe('  send me\n');controller.setText('later edit');await controller.flush();await controller.clearSent(sent);
 expect(backend.text).toBe('later edit');expect(controller.getSnapshot().text).toBe('later edit');controller.release();
});
it('preserves tombstone revisions on reconnect and restores durable drafts',async()=>{
 const {createDraftController}=await load();const backend=server();const first=createDraftController('bot:b',backend.transport);await first.load();const sent=await first.prepareSend();await first.clearSent(sent);first.release();
 const next=createDraftController('bot:b',backend.transport);await next.load();next.setText('new');await next.flush();expect(backend.text).toBe('new');expect(next.getSnapshot().conflict).toBe(false);next.release();
});

it('persists edits made after a conflict as recovery candidates instead of losing them on close',async()=>{
 const {createDraftController}=await load();const backend=server();const controller=createDraftController('bot:b',backend.transport);
 await controller.load();controller.setText('local');
 // A second host advances the saved revision before this editor saves.
 await backend.transport.request('/draft',{method:'POST',body:JSON.stringify({text:'remote',expectedRevision:'r1'})});
 await controller.flush();expect(controller.getSnapshot().conflict).toBe(true);
 controller.setText('newer local after conflict');await controller.flush();
 expect(backend.recovery.some(item=>item.text==='newer local after conflict')).toBe(true);
 expect(backend.text).toBe('remote');await controller.release();
});

it('keeps IME composition and Shift+Enter from submitting either composer',async()=>{
 const {submitComposerOnEnter}=await load();let sent=0;let prevented=0;
 const event=(extra:unknown={})=>({key:'Enter',shiftKey:false,nativeEvent:{},currentTarget:{form:{requestSubmit(){sent++;}}},preventDefault(){prevented++;},...extra as object});
 submitComposerOnEnter(event({nativeEvent:{isComposing:true}}),true);
 submitComposerOnEnter(event({nativeEvent:{keyCode:229}}),true);
 submitComposerOnEnter(event({isComposing:true}),true);
 submitComposerOnEnter(event({shiftKey:true}),true);
 expect(sent).toBe(0);expect(prevented).toBe(0);
 submitComposerOnEnter(event(),true);expect(sent).toBe(1);
 submitComposerOnEnter(event(),false);expect(sent).toBe(1);
});

it('does not overwrite typing while an explicit saved-version reload is pending',async()=>{
 const {createDraftController}=await load();const backend=server();let slow=false;let release:((r:Response)=>void)|undefined;
 const controller=createDraftController('bot:b',{request:(path:string,init?:RequestInit)=>{if(slow&&!init?.method){slow=false;return new Promise<Response>(resolve=>{release=resolve;});}return backend.transport.request(path,init);}});
 await controller.load();slow=true;const choosing=controller.useSaved();controller.setText('typed during reload');release!(Response.json({draft:{text:'old',revision:'r1'},revision:'r1',recovery:[]}));await choosing;
 expect(controller.getSnapshot().text).toBe('typed during reload');await controller.release();
});

it('flushAll awaits dirty cached composers without depending on a React unmount return value',async()=>{
 const {createComposerDrafts}=await load();const backend=server(null);let finish: (()=>void)|undefined;
 const waiting=new Promise<void>(resolve=>{finish=resolve;});
 const transport={async request(path:string,init?:RequestInit){if(init?.method==='POST')await waiting;return backend.transport.request(path,init);}};
 const React={useEffect(){},useSyncExternalStore:(_subscribe:unknown,read:()=>unknown)=>read()};
 const drafts=createComposerDrafts(React,transport);const [,, ,controller]=drafts.useComposerDraft('bot:cached');await controller.load();controller.setText('  last draft\n');
 const flush=drafts.flushAll();let done=false;void flush.then(()=>{done=true;});await Promise.resolve();expect(done).toBe(false);
 finish!();await flush;expect(backend.text).toBe('  last draft\n');
});
