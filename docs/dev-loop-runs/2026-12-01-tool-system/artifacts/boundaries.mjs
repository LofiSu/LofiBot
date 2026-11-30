import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalEnv } from '/Users/sulin/deepseek-super-agent/.worktrees/tool-system-redesign/src/env/local-env.ts';
import { assertAllowedUrl } from '/Users/sulin/deepseek-super-agent/.worktrees/tool-system-redesign/src/env/browser-errands.ts';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-boundary-'));
const env = new LocalEnv(root,{maxOutputBytes:10,timeoutMs:3000,sandbox:{enabled:false},env:{PATH:process.env.PATH}});
const cmd = code => `${JSON.stringify(process.execPath)} -e '${code.replace(/'/g,"'\\''")}'`;
const output=await env.bash('worker_bytes',cmd('process.stdout.write("你".repeat(20))'));
console.log(JSON.stringify({case:'utf8_byte_limit',configured:10,actualBytes:Buffer.byteLength(output.stdout),text:output.stdout}));
const env2 = new LocalEnv(root,{maxOutputBytes:100,timeoutMs:3000,sandbox:{enabled:false},env:{PATH:process.env.PATH}});
const split=await env2.bash('worker_split',cmd('process.stdout.write(Buffer.from([0xe4]));setTimeout(()=>process.stdout.write(Buffer.from([0xbd,0xa0])),100)'));
console.log(JSON.stringify({case:'split_utf8',expected:'你',actual:split.stdout}));
for(const raw of ['http://127.0.0.1:99/path','http://169.254.169.254/latest/meta-data','http://2130706433/path']) {
 try { console.log(JSON.stringify({case:'explicit_private_allowed',input:raw,result:assertAllowedUrl(raw,['127.0.0.1','169.254.169.254']).href})); }catch(error){console.log(JSON.stringify({case:'explicit_private_allowed',input:raw,error:error.message}));}
}
const outside=path.join(root,'outside');fs.writeFileSync(outside,'sentinel');
const workspace=env2.workspace('worker_safe');fs.symlinkSync(outside,path.join(workspace,'link'));
for(const p of ['../outside','link']){try{console.log({case:'file_boundary',p,result:await env2.readFile('worker_safe',p)})}catch(error){console.log(JSON.stringify({case:'file_boundary',p,error:error.message}))}}
fs.rmSync(root,{recursive:true,force:true});
