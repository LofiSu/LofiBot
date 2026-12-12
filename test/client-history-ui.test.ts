import { expect,it,vi,afterEach } from 'vitest';
import { pathToFileURL } from 'node:url';
const load=()=>import(pathToFileURL(process.cwd()+'/src/client/web/history.mjs').href);
afterEach(()=>vi.useRealTimers());
it('loads every opaque-cursor page without dropping newer turns or expanded content',async()=>{
 const {createHistoryController}=await load();const rows=Array.from({length:125},(_,i)=>({id:String(i),prompt:'P'+i,reply:'R'+i,status:'completed'}));
 const history=createHistoryController({botId:'bot',transport:{async request(path:string){const url=new URL(path,'http://local');const before=url.searchParams.get('before');const end=before?Number(before.slice(7)):rows.length;const start=Math.max(0,end-20);return Response.json({turns:rows.slice(start,end),hasMore:start>0,before:start>0?'opaque:'+start:null});}}});
 await history.loadLatest();while(history.getSnapshot().hasMore)await history.loadOlder();expect(history.getSnapshot().turns).toHaveLength(125);expect(history.getSnapshot().turns[0].id).toBe('0');history.acceptTurn({id:'125',prompt:'new',reply:'newer',status:'completed'});await history.loadLatest();expect(history.getSnapshot().turns).toHaveLength(126);history.dispose();
});
it('loads exact reply and prompt continuations and rejects stale versions without mixing text',async()=>{
 const {createHistoryController}=await load();let stale=false;const calls:string[]=[];
 const history=createHistoryController({botId:'b',transport:{async request(path:string){calls.push(path);if(path.includes('/reply?'))return stale?Response.json({error:'changed'},{status:409}):Response.json({text:path.includes('field=prompt')?' owner rest':' reply rest',nextOffset:null,replyVersion:path.includes('field=prompt')?'pv':'rv',totalCharacters:20});return Response.json({turns:[{id:'t',prompt:'owner',promptTruncated:true,promptOffset:5,promptVersion:'pv',reply:'reply',replyTruncated:true,replyOffset:5,replyVersion:'rv',status:'completed'}]});}}});
 await history.loadLatest();await history.loadRemainder('t','reply');await history.loadRemainder('t','prompt');await history.loadLatest();expect(history.getSnapshot().turns[0]).toMatchObject({reply:'reply reply rest',prompt:'owner owner rest',replyTruncated:false,promptTruncated:false});
 expect(calls.some(path=>path.includes('offset=5')&&path.includes('version=rv'))).toBe(true);
 stale=true;history.acceptTurn({id:'other',reply:'old',replyTruncated:true,replyOffset:3,replyVersion:'old',prompt:'x',status:'completed'});await expect(history.loadRemainder('other')).rejects.toThrow(/changed/i);expect(history.getSnapshot().turns.find((turn:any)=>turn.id==='other').reply).toBe('old');history.dispose();
});
it('polls provisional previews while sending and rejects late running snapshots after a final reply',async()=>{
 vi.useFakeTimers();const {createHistoryController}=await load();let reads=0;
 const history=createHistoryController({botId:'b',transport:{async request(){reads++;return Response.json({turns:[{id:'t',prompt:'hello',status:'running',preview:'partial'}]});}}});
 history.addPending({id:'t',prompt:'hello'});history.startPolling();await vi.advanceTimersByTimeAsync(900);expect(reads).toBeGreaterThan(0);expect(history.getSnapshot().turns[0].preview).toBe('partial');history.acceptTurn({id:'t',prompt:'hello',status:'completed',reply:'final'});await history.loadLatest();expect(history.getSnapshot().turns[0]).toMatchObject({status:'completed',reply:'final'});history.stopPolling();history.dispose();expect(vi.getTimerCount()).toBe(0);
});

it('anchors older-page insertion to the same visible message despite live output below it',async()=>{
 const {captureHistoryAnchor,restoreHistoryAnchor}=await load();let messageTop=120;
 const node={dataset:{turnId:'visible'},getBoundingClientRect:()=>({top:messageTop,bottom:messageTop+50})};
 const viewport={scrollTop:300,scrollHeight:1000,getBoundingClientRect:()=>({top:100}),querySelectorAll:()=>[node]};
 const anchor=captureHistoryAnchor(viewport);viewport.scrollHeight=1600;messageTop=520;restoreHistoryAnchor(viewport,anchor);
 // Only 400px of older messages precede this anchor; the other 200px is live output below.
 expect(viewport.scrollTop).toBe(700);
});

it('assembles multi-chunk Unicode text exactly and retains it across later first-page refreshes',async()=>{
 const {createHistoryController}=await load();const text='🙂正文\n'.repeat(12000);const version='a'.repeat(64);let requests=0;
 const history=createHistoryController({botId:'unicode',transport:{async request(path:string){const url=new URL(path,'http://local');if(url.pathname.endsWith('/reply')){requests++;const offset=Number(url.searchParams.get('offset'));const end=Math.min(text.length,offset+4096);return Response.json({text:text.slice(offset,end),nextOffset:end===text.length?null:end,replyVersion:version,totalCharacters:text.length});}return Response.json({turns:[{id:'t',prompt:'x',reply:text.slice(0,8),replyOffset:8,replyTruncated:true,replyVersion:version,status:'completed'}]});}}});
 await history.loadLatest();await history.loadRemainder('t');await history.loadLatest();expect(requests).toBeGreaterThan(10);expect(history.getSnapshot().turns[0].reply).toBe(text);expect(history.getSnapshot().turns[0].replyTruncated).toBe(false);history.dispose();
});

// Exercise the UI against the actual Store and bounded backend handler, rather
// than an independent frontend response mock that can hide cursor contracts.
async function integratedHistoryFixture(name: string) {
 const [{mkdtempSync,rmSync},{tmpdir},{join},{Store},{ClientBotRegistry},{createClientHistoryRoutes},{createHistoryController}] = await Promise.all([
  import('node:fs'),import('node:os'),import('node:path'),import('../src/store/index.ts'),import('../src/client/registry.ts'),import('../src/client/history.ts'),load(),
 ]);
 const home=mkdtempSync(join(tmpdir(),'history-ui-integrated-'));const store=new Store(home);
 const registry=new ClientBotRegistry(store,[{id:'local',status:'ready',engines:['ds-agent']}]);const bot=registry.create({name,purpose:'Review history',device:'local',engine:'ds-agent'});
 const handler=createClientHistoryRoutes({store,registry});
 const history=createHistoryController({botId:bot.id,transport:{async request(path:string,init?:RequestInit){return handler(new Request('http://localhost'+path,init))!;}}});
 const append=(start:number,end:number)=>{for(let order=start;order<end;order++)store.putDoc('client_bot_turn_v1',bot.id+'-'+order,{id:bot.id+'-'+order,version:1,order,botId:bot.id,prompt:'P'+order,reply:'R'+order,status:'completed',createdAt:new Date(order*1000).toISOString()});};
 return{history,append,turnAt(order:number){return registry.history(bot.id).find(turn=>turn.order===order)!;},close(){history.dispose();store.close();rmSync(home,{recursive:true,force:true});}};
}
it('backfills a cross-host burst after the old history was fully paged without losing messages',async()=>{
 const fixture=await integratedHistoryFixture('Burst');
 try{
  fixture.append(0,30);await fixture.history.loadLatest();while(fixture.history.getSnapshot().hasMore)await fixture.history.loadOlder();
  fixture.append(30,55);await fixture.history.loadLatest();await fixture.history.loadOlder();
  expect(fixture.history.getSnapshot().turns.map((turn:any)=>turn.order)).toEqual([...Array(55).keys()]);
  expect(fixture.history.getSnapshot().hasMore).toBe(false);
 }finally{fixture.close();}
});
it('keeps overlapping older pages in canonical chronological order after another host adds a page',async()=>{
 const fixture=await integratedHistoryFixture('Overlap');
 try{
  fixture.append(0,20);await fixture.history.loadLatest();fixture.append(20,45);await fixture.history.loadLatest();await fixture.history.loadOlder();
  expect(fixture.history.getSnapshot().turns.map((turn:any)=>turn.order)).toEqual([...Array(45).keys()]);
 }finally{fixture.close();}
});

it('backfills multiple cross-host pages even when a new POST receipt is already visible',async()=>{
 const fixture=await integratedHistoryFixture('Receipt seam');
 try{
  fixture.append(0,30);await fixture.history.loadLatest();while(fixture.history.getSnapshot().hasMore)await fixture.history.loadOlder();
  fixture.append(30,100);fixture.history.acceptTurn(fixture.turnAt(99));await fixture.history.loadLatest();
  expect(fixture.history.getSnapshot().turns.map((turn:any)=>turn.order)).toEqual([...Array(100).keys()]);
 }finally{fixture.close();}
});
it('retains the oldest unread cursor while backfilling several newer pages',async()=>{
 const fixture=await integratedHistoryFixture('Old boundary');
 try{
  fixture.append(0,70);await fixture.history.loadLatest();const before=fixture.history.getSnapshot().before;
  fixture.append(70,145);await fixture.history.loadLatest();
  expect(fixture.history.getSnapshot().before).toBe(before);expect(fixture.history.getSnapshot().hasMore).toBe(true);
  expect(fixture.history.getSnapshot().turns.map((turn:any)=>turn.order)).toEqual([...Array(95).keys()].map(order=>order+50));
  while(fixture.history.getSnapshot().hasMore)await fixture.history.loadOlder();
  expect(fixture.history.getSnapshot().turns.map((turn:any)=>turn.order)).toEqual([...Array(145).keys()]);
 }finally{fixture.close();}
});
