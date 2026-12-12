import { afterEach,expect,it,vi } from 'vitest';
import { pathToFileURL } from 'node:url';
const load=()=>import(pathToFileURL(process.cwd()+'/src/client/web/terminals.mjs').href);
afterEach(()=>vi.useRealTimers());
function terminal(){let input:((data:string)=>void)|undefined;let resize:((size:unknown)=>void)|undefined;let disposed=0;return{cols:80,rows:24,open(){},write(){},focus(){},onData(listener:(data:string)=>void){input=listener;return{dispose(){input=undefined;}};},onResize(listener:(size:unknown)=>void){resize=listener;return{dispose(){resize=undefined;}};},dispose(){disposed++;},type(data:string){input?.(data);},resizeEvent(size:unknown){resize?.(size);},get disposed(){return disposed;}};}
it('pins input and resize to independent shells across projects and closes only the selected tab',async()=>{
 vi.useFakeTimers();const {createTerminalManager}=await load();const calls:any[]=[];let next=0;
 const manager=createTerminalManager({async request(path:string,init:RequestInit){calls.push({path,body:JSON.parse(String(init.body))});return Response.json(path.endsWith('/open')?{sessionId:'session'+(++next)}:path.endsWith('/poll')?{output:'',exited:false}:{});}});
 const a=terminal(),b=terminal();const first=await manager.open({id:'p1',name:'One'}, {},()=>a);const second=await manager.open({id:'p2',name:'Two'}, {},()=>b);
 manager.select(first);a.type('pwd\r');b.type('echo two\r');a.resizeEvent({cols:100,rows:30,colsChanged:true,rowsChanged:true});await Promise.resolve();await Promise.resolve();
 expect(calls.find(c=>c.path==='/api/workspace/terminal/session1/input')?.body.bytes).toEqual([...new TextEncoder().encode('pwd\r')]);
 expect(calls.find(c=>c.path==='/api/workspace/terminal/session2/input')?.body.bytes).toEqual([...new TextEncoder().encode('echo two\r')]);
 expect(calls.find(c=>c.path==='/api/workspace/terminal/session1/resize')?.body).toEqual({cols:100,rows:30});
 expect(manager.getSnapshot().tabs.map((tab:any)=>tab.projectId)).toEqual(['p1','p2']);
 await manager.close(first);expect(calls.filter(c=>c.path.endsWith('/close')).map(c=>c.path)).toEqual(['/api/workspace/terminal/session1/close']);expect(b.disposed).toBe(0);
 expect(manager.getSnapshot().activeId).toBe(second);await manager.dispose();expect(calls.filter(c=>c.path.endsWith('/close'))).toHaveLength(2);expect(a.disposed).toBe(1);expect(b.disposed).toBe(1);expect(vi.getTimerCount()).toBe(0);
});
it('reserves pending tab capacity and closes late-opened sessions after disposal',async()=>{
 const {createTerminalManager}=await load();let finish:((response:Response)=>void)|undefined;const closed:string[]=[];
 const manager=createTerminalManager({async request(path:string){if(path.endsWith('/open'))return new Promise<Response>(resolve=>{finish=resolve;});if(path.endsWith('/close'))closed.push(path);return Response.json({});}},{maxTabs:1});
 const opening=manager.open({id:'p',name:'P'}, {},terminal);await Promise.resolve();expect(()=>manager.add({id:'p',name:'P'})).toThrow(/limit/i);
 await manager.dispose();finish!(Response.json({sessionId:'late'}));await opening;expect(closed).toEqual(['/api/workspace/terminal/late/close']);
});
it('releases backend quota on exit and keeps the transcript tab until explicitly closed',async()=>{
 const {createTerminalManager}=await load();const closed:string[]=[];
 const manager=createTerminalManager({async request(path:string){if(path.endsWith('/close'))closed.push(path);return Response.json(path.endsWith('/open')?{sessionId:'ended'}:path.endsWith('/poll')?{output:'done',exited:true}:{});}});
 const id=await manager.open({id:'p',name:'P'}, {},terminal);await new Promise(resolve=>setTimeout(resolve,0));expect(manager.getSnapshot().tabs[0].status).toBe('exited');expect(closed).toEqual(['/api/workspace/terminal/ended/close']);await manager.close(id);await manager.dispose();expect(closed).toHaveLength(1);
});

it('caps all user-created tabs at twelve, including unmounted reservations',async()=>{
 const {createTerminalManager}=await load();let calls=0;
 const manager=createTerminalManager({async request(){calls++;return Response.json({});}},{maxTabs:48});
 for(let i=0;i<12;i++)manager.add({id:'p',name:'Project'});
 expect(()=>manager.add({id:'p',name:'Project'})).toThrow(/limit/);expect(calls).toBe(0);
 const first=manager.getSnapshot().tabs[0].id;await manager.close(first);expect(()=>manager.add({id:'p',name:'Project'})).not.toThrow();await manager.dispose();
});

it('closes failed I/O sessions and keeps their transcript available',async()=>{
 const {createTerminalManager}=await load();const closed:string[]=[];const errors:unknown[]=[];const shell=terminal();
 const manager=createTerminalManager({async request(path:string){if(path.endsWith('/input'))return new Response('{}',{status:500});if(path.endsWith('/close'))closed.push(path);return Response.json(path.endsWith('/open')?{sessionId:'failed'}:path.endsWith('/poll')?{output:'',exited:false}:{});}},{onError:(error:unknown)=>errors.push(error)});
 await manager.open({id:'p',name:'Project'}, {},()=>shell);shell.type('x');await new Promise(resolve=>setTimeout(resolve,0));
 expect(manager.getSnapshot().tabs[0].status).toBe('failed');expect(closed).toEqual(['/api/workspace/terminal/failed/close']);expect(shell.disposed).toBe(0);expect(errors.length).toBeGreaterThan(0);await manager.dispose();expect(shell.disposed).toBe(1);
});
