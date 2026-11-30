/** Window-owned PTY tabs. Every tab pins its original project and session ID;
 * hiding a tab or switching projects never closes its shell. Explicit tab close
 * closes one session; disposing the window closes all sessions it owns. Historic
 * imported shell counts are never used to spawn executable sessions.
 */
export function createTerminalManager(transport, { maxTabs = 12, onError = () => {} } = {}) {
  const limit = Math.max(1, Math.min(12, maxTabs));
  const records = new Map(); const retired = new Set(); const listeners = new Set(); const counts = new Map();
  let activeId = ''; let disposed = false; let snapshot = { tabs: [], activeId: '' };
  const publish = () => {
    snapshot = { activeId, tabs: [...records.values()].map(({id,projectId,projectName,label,status,error})=>({id,projectId,projectName,label,status,error})) };
    for(const listener of listeners) listener();
  };
  async function request(path, body, signal) {
    const response = await transport.request(path, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), signal });
    if(!response.ok) {
      const failure=await response.json().catch(()=>null);
      throw new Error(typeof failure?.error==='string'?failure.error:`Terminal request failed (${response.status}).`);
    }
    return response.status===204?{}:response.json();
  }
  const operation = (record,op,body) => request('/api/workspace/terminal/'+encodeURIComponent(record.sessionId)+'/'+op,body,record.abort.signal);
  function stopIO(record) {
    if(record.ioStopped)return;
    record.ioStopped=true;record.abort.abort();clearTimeout(record.timer);
    for(const subscription of record.subscriptions)subscription.dispose();record.subscriptions=[];
    record.observer?.disconnect();
    if(record.terminal?.options)record.terminal.options.disableStdin=true;
  }
  async function closeRemote(record) {
    if(!record.sessionId||record.remoteClosed)return;
    if(record.remoteClosing)return record.remoteClosing;
    record.remoteClosing=request('/api/workspace/terminal/'+encodeURIComponent(record.sessionId)+'/close',{},AbortSignal.timeout(8000))
      .then(()=>{record.remoteClosed=true;}).finally(()=>{record.remoteClosing=null;});
    return record.remoteClosing;
  }
  function disposeRenderer(record) { if(record.terminal&&!record.rendererDisposed){record.rendererDisposed=true;record.terminal.dispose();} }
  async function finish(record,status,error='') {
    if(record.closed)return;
    stopIO(record);record.status=status;record.error=error;publish();
    try { await closeRemote(record); }
    catch(failure){record.status='close-failed';record.error='Session cleanup failed; close this tab again to retry.';publish();onError(failure);}
    if(error)onError(new Error(error));
  }
  async function poll(record) {
    if(record.closed||record.ioStopped||disposed)return;
    try {
      const result=await operation(record,'poll',{});
      if(record.closed||record.ioStopped||disposed)return;
      if(typeof result.output==='string'&&result.output)record.terminal.write(result.output);
      if(result.exited){await finish(record,'exited');return;}
      record.timer=setTimeout(()=>void poll(record),250);
    } catch(error) {if(!record.closed&&!record.ioStopped)await finish(record,'failed',error.message);}
  }
  const api={
    getSnapshot:()=>snapshot,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    add(project){
      if(disposed)throw new Error('Terminal manager is disposed.');
      if(records.size+retired.size>=limit)throw new Error(`Terminal tab limit (${limit}) reached. Close a tab before opening another.`);
      if(!project?.id)throw new Error('Open a validated project before creating a shell.');
      const count=(counts.get(project.id)??0)+1;counts.set(project.id,count);
      const id=crypto.randomUUID();const name=project.name||project.id;
      records.set(id,{id,projectId:project.id,projectName:name,label:name+' · Shell '+count,status:'queued',error:'',closed:false,opening:false,terminal:null,sessionId:null,remoteClosed:false,remoteClosing:null,rendererDisposed:false,ioStopped:false,abort:new AbortController(),subscriptions:[],observer:null,timer:null,input:Promise.resolve(),openPromise:null});
      activeId=id;publish();return id;
    },
    select(id){const record=records.get(id);if(!record)return;activeId=id;publish();record.terminal?.focus();},
    focus(){records.get(activeId)?.terminal?.focus();},
    async attach(id,element,terminalFactory){
      const record=records.get(id);if(!record||record.closed)return;
      if(record.openPromise)return record.openPromise;
      if(record.status!=='queued')return;
      record.opening=true;record.status='opening';publish();
      record.openPromise=(async()=>{
        try {
          if(typeof terminalFactory!=='function')throw new Error('This host has not connected its terminal renderer.');
          const terminal=await terminalFactory({cursorBlink:true,convertEol:false,scrollback:5000});record.terminal=terminal;
          if(record.closed||disposed){disposeRenderer(record);return;}
          terminal.open(element);
          // Do not abort an in-flight open when the tab closes: retain its response
          // identity so a session created late can still be closed precisely.
          const result=await request('/api/workspace/projects/'+encodeURIComponent(record.projectId)+'/terminal/open',{cols:terminal.cols||80,rows:terminal.rows||24},AbortSignal.timeout(15000));
          if(typeof result.sessionId!=='string'||!result.sessionId)throw new Error('Invalid terminal session response.');
          record.sessionId=result.sessionId;
          if(record.closed||disposed){await closeRemote(record);return;}
          record.subscriptions.push(terminal.onData(data=>{
            if(record.closed||record.ioStopped)return;
            const bytes=Array.from(new TextEncoder().encode(data));
            record.input=record.input.then(()=>record.closed||record.ioStopped?undefined:operation(record,'input',{bytes})).catch(error=>finish(record,'failed',error.message));
          }));
          if(terminal.onResize)record.subscriptions.push(terminal.onResize(size=>{if(!record.closed&&!record.ioStopped)void operation(record,'resize',{cols:size.cols,rows:size.rows}).catch(error=>finish(record,'failed',error.message));}));
          if(typeof ResizeObserver!=='undefined'&&terminal.resize){
            record.observer=new ResizeObserver(entries=>{
              const rect=entries[0]?.contentRect;if(!rect||rect.width<20||rect.height<20||record.closed||record.ioStopped)return;
              const cols=Math.max(2,Math.floor(rect.width/9)),rows=Math.max(1,Math.floor(rect.height/18));
              if(terminal.cols!==cols||terminal.rows!==rows)terminal.resize(cols,rows);
            });record.observer.observe(element);
          }
          record.status='running';publish();if(activeId===id)terminal.focus();void poll(record);
        }catch(error){
          if(!record.closed&&!disposed)await finish(record,'failed',error.message);
          else {
            if(!disposed&&record.sessionId&&!record.remoteClosed){
              record.status='close-failed';record.error='Late session cleanup failed. Close this tab again to retry.';records.set(record.id,record);if(!activeId)activeId=record.id;publish();
            }
            onError(error);
          }
        }finally{record.opening=false;retired.delete(record);}
      })();
      return record.openPromise;
    },
    async open(project,element,factory){const id=api.add(project);await api.attach(id,element,factory);return id;},
    async close(id=activeId){
      const record=records.get(id)??[...retired].find(item=>item.id===id);if(!record)return;
      record.closed=true;stopIO(record);disposeRenderer(record);records.delete(id);
      if(record.opening)retired.add(record);
      if(activeId===id)activeId=[...records.keys()].at(-1)??'';publish();
      try {await closeRemote(record);}
      catch(error){
        if(!disposed){record.status='close-failed';record.error='Could not close the session. Retry Close shell.';records.set(id,record);retired.delete(record);activeId=id;publish();}
        onError(error);throw error;
      }
    },
    async dispose(){
      if(disposed)return;disposed=true;
      await Promise.allSettled([...records.keys()].map(id=>api.close(id)));
      listeners.clear();
    },
  };
  return api;
}
