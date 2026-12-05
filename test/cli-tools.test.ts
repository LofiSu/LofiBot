import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Store } from '../src/store/sqlite.ts'
const dirs:string[]=[]
afterEach(()=>{for(const p of dirs.splice(0))fs.rmSync(p,{recursive:true,force:true})})
function home(){const p=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-cli-tools-'));dirs.push(p);return p}
function run(p:string,args:string[]=[],env:NodeJS.ProcessEnv={}){
 return spawnSync(process.execPath,['--import','tsx','src/cli/main.ts','tools','--json',...args],{cwd:process.cwd(),encoding:'utf8',timeout:15000,env:{...process.env,LOFIBOT_HOME:p,LOFIBOT_MCP_SERVERS:'',LOFIBOT_LOCAL_AGENTS:'',LOFIBOT_BROWSER_ERRANDS:'',LOFIBOT_TOOL_PERMISSIONS:'',NODE_NO_WARNINGS:'1',...env}})
}
it('prints a configuration preview from the shared catalog without creating owner state',()=>{
 const p=home();const out=run(p,['--role','worker']);expect(out.status,out.stderr).toBe(0);const report=JSON.parse(out.stdout)
 expect(report.mode).toBe('configuration-preview');expect(report.role).toBe('worker');expect(report.discovery).toBe('not-requested')
 expect(report.tools).toEqual(expect.arrayContaining([expect.objectContaining({name:'bash',source:'builtin',module:'M9',availability:'available',execution:'unverified'})]))
 expect(report.tools.find((t:{name:string})=>t.name==='create_worker').availability).not.toBe('available')
 expect(fs.readdirSync(p)).toEqual([])
})
it('does not launch configured MCP by default and discovers only when explicitly requested',()=>{
 const p=home(),marker=path.join(p,'started'),fixture=path.join(p,'server.mjs')
 fs.writeFileSync(fixture,`import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(marker)},'started\\n');await import(${JSON.stringify(new URL('./fixtures/fake-mcp-server.mjs',import.meta.url).href)});`)
 const env={LOFIBOT_MCP_SERVERS:JSON.stringify([{name:'fixture',command:process.execPath,args:[fixture],env:{SERVICE_TOKEN:'SECRET_DIAGNOSTIC_SENTINEL'}}])}
 const offline=run(p,[],env);expect(offline.status,offline.stderr).toBe(0);expect(fs.existsSync(marker)).toBe(false);expect(JSON.parse(offline.stdout).mcp).toMatchObject({configuredServers:1,discovery:'not-requested'})
 const discovered=run(p,['--discover'],env);expect(discovered.status,discovered.stderr).toBe(0);expect(fs.readFileSync(marker,'utf8')).toBe('started\n')
 expect(JSON.parse(discovered.stdout).tools).toEqual(expect.arrayContaining([expect.objectContaining({name:'mcp__fixture__echo',source:'mcp'})]));expect(discovered.stdout).not.toContain('SECRET_DIAGNOSTIC_SENTINEL');expect(discovered.stdout).not.toContain(fixture)
})
it('reads persistent restricted policy without modifying the owner database',()=>{
 const p=home(),store=new Store(p);store.putDoc('runtime_policy','tool_permissions',{mode:'restricted'});store.close()
 const before=fs.readFileSync(path.join(p,'lofibot.db'));const out=run(p,['--role','worker']);expect(out.status,out.stderr).toBe(0)
 const report=JSON.parse(out.stdout);expect(report.restricted).toBe(true);expect(report.tools.find((t:{name:string})=>t.name==='bash').availability).toBe('restricted');expect(fs.readFileSync(path.join(p,'lofibot.db'))).toEqual(before)
})
it.each([['--role','admin'],['--session'],['--unknown']])('rejects invalid flags safely: %j',(...args)=>{
 const out=run(home(),args);expect(out.status).toBe(1);expect(out.stderr).toMatch(/usage: lofibot tools/)
})
it('reports malformed config without returning its raw contents',()=>{
 const out=run(home(),[],{LOFIBOT_MCP_SERVERS:'SECRET_DIAGNOSTIC_SENTINEL {'});expect(out.status,out.stderr).toBe(0)
 expect(JSON.parse(out.stdout).diagnostics).toContainEqual({source:'mcp',code:'INVALID_CONFIG'});expect(out.stdout+out.stderr).not.toContain('SECRET_DIAGNOSTIC_SENTINEL')
})
it('inspects optional configuration without invoking agents/browser or reading vault values',()=>{
 const p=home(),marker=path.join(p,'optional-started')
 fs.writeFileSync(path.join(p,'local-agents.json'),JSON.stringify([{id:'fixture',command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`,'{task}']}]))
 fs.mkdirSync(path.join(p,'skills','fixture'),{recursive:true});fs.writeFileSync(path.join(p,'skills','fixture','SKILL.md'),'---\nname: Fixture\ndescription: fixture skill\n---\nDo fixture work.\n')
 fs.writeFileSync(path.join(p,'vault.json'),'SECRET_VAULT_SENTINEL invalid json',{mode:0o600})
 const env={LOFIBOT_BROWSER_ERRANDS:JSON.stringify({enabled:true,allowedHosts:['example.com'],driver:{kind:'command',command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'browser')`]}})}
 const out=run(p,[],env);expect(out.status,out.stderr).toBe(0);const report=JSON.parse(out.stdout)
 expect(report.tools).toEqual(expect.arrayContaining([expect.objectContaining({name:'delegate_agent',execution:'unverified'}),expect.objectContaining({name:'browser_read',execution:'unverified'}),expect.objectContaining({name:'list_vault_entries',availability:'unverified',reason:'VAULT_CONTENT_NOT_INSPECTED'})]))
 expect(fs.existsSync(marker)).toBe(false);expect(out.stdout+out.stderr).not.toContain('SECRET_VAULT_SENTINEL');expect(fs.readFileSync(path.join(p,'vault.json'),'utf8')).toBe('SECRET_VAULT_SENTINEL invalid json')
})
it('does not start MCP discovery under the persisted restricted policy',()=>{
 const p=home(),marker=path.join(p,'started'),store=new Store(p);store.putDoc('runtime_policy','tool_permissions',{mode:'restricted'});store.close()
 const out=run(p,['--discover'],{LOFIBOT_MCP_SERVERS:JSON.stringify([{name:'fixture',command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`]}])})
 expect(out.status,out.stderr).toBe(0);expect(JSON.parse(out.stdout).discovery).toBe('restricted');expect(fs.existsSync(marker)).toBe(false)
})
