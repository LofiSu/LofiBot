import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { SessionJournal } from '../../src/harness/session.ts'
import { Store } from '../../src/store/sqlite.ts'

it('never publishes a rolled-back compaction into SQLite or its diagnostic JSONL mirror', () => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'context-rollback-'))
  const store=new Store(home)
  const journal=new SessionJournal(path.join(home,'sessions'),store,()=>{})
  try {
    journal.append('router',{role:'user',kind:'message',content:'original'})
    const before=journal.history('router')
    const append=store.appendMessage.bind(store)
    const spy=vi.spyOn(store,'appendMessage').mockImplementation((...args)=>{append(...args);throw Error('injected SQLite write failure')})
    expect(()=>journal.appendCompaction('router',before,{compaction:{summary:'invalid'}})).toThrow('injected')
    spy.mockRestore()
    expect(journal.history('router')).toEqual(before)
    store.close()
    expect(() => journal.history('router')).toThrow(/open.*store/i)
    const reopened = new Store(home)
    try { expect(new SessionJournal(path.join(home, 'sessions'), reopened, () => {}).history('router')).toEqual(before) }
    finally { reopened.close() }
    const mirror = fs.readFileSync(path.join(home, 'sessions/router.jsonl'), 'utf8')
    expect(mirror).not.toContain('invalid')
  } finally { if(store.isOpen)store.close();fs.rmSync(home,{recursive:true,force:true}) }
})

it('manual compact never launches configured MCP processes', () => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'context-cli-no-tools-'))
  const marker=path.join(home,'external-process-started')
  const store=new Store(home)
  store.upsertSession({id:'worker_idle',role:'worker',status:'idle',createdAt:new Date().toISOString(),heartbeat:new Date().toISOString()})
  store.close()
  try {
    const result=spawnSync(process.execPath,['--import','tsx','src/cli/main.ts','compact','--session','worker_idle'],{
      cwd:process.cwd(),encoding:'utf8',timeout:15000,env:{...process.env,NODE_NO_WARNINGS:'1',LOFIBOT_HOME:home,
        LOFIBOT_GATEWAY_URL:'',LOFIBOT_API_BASE:'http://127.0.0.1:9/v1',LOFIBOT_API_KEY:'fixture-key',LOFIBOT_API_MODEL:'fixture-model',
        LOFIBOT_MCP_SERVERS:JSON.stringify([{name:'sentinel',command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');process.stdin.resume()`],timeoutMs:1000}]),
      },
    })
    expect(result.status,result.stderr).toBe(0)
    expect(result.stdout).toContain('"compacted":false')
    expect(fs.existsSync(marker)).toBe(false)
  } finally {fs.rmSync(home,{recursive:true,force:true})}
})
