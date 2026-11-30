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
