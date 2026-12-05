import fs from 'node:fs';
import readline from 'node:readline';
const [scenario, logFile] = process.argv.slice(2); let version=1;
const log=(event,data={})=>fs.appendFileSync(logFile,JSON.stringify({at:Date.now(),event,...data})+'\n');
const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
const listed=()=>[{name:'echo',description:'echo-v'+version,inputSchema:{type:'object',properties:{value:{type:version===1?'string':'number'}}}},{name:'bad.name.'+'x'.repeat(90),description:'long-invalid-provider-name',inputSchema:{type:'object'}}];
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);log('received',{message:m});
if(m.method==='initialize')return send(m.id,{protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:true}},serverInfo:{name:'audit-fixture',version:'1'}});
if(m.method==='tools/list'){log('list',{version});return setTimeout(()=>send(m.id,{tools:listed()}),scenario==='slow-list'?180:0);}
if(m.method!=='tools/call')return;
const name=m.params.name;
if(name==='delayed'){const ms=m.params.arguments.delay;return setTimeout(()=>{log('side-effect',{name});send(m.id,{content:[{type:'text',text:'effect-completed'}]});},ms);}
if(name==='resource')return send(m.id,{content:[{type:'resource',resource:{uri:'audit://text',mimeType:'text/plain',text:'TOKEN_AUDIT_SENTINEL'}}]});
if(name==='binary')return send(m.id,{content:[{type:'image',mimeType:'image/png',data:Buffer.alloc((m.params.arguments.megabytes??7)*1024*1024,65).toString('base64')}]});
if(name==='change'){version=2;process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\n');}
send(m.id,{content:[{type:'text',text:JSON.stringify({name,args:m.params.arguments,version})}]});
});
