import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalEnv } from '../src/env/local-env.ts'
const homes: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const home of homes.splice(0)) fs.rmSync(home, {recursive:true,force:true}) })
function fixture() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-read-limit-'));homes.push(root)
 const env=new LocalEnv(root,{env:{},sandbox:{enabled:false}})
 const file=path.join(env.workspace('worker'),'data')
 return {env,file,dir:path.dirname(file)}
}
it('rejects files exceeding the default one MiB limit',async()=>{
 const {env,file}=fixture();fs.writeFileSync(file,Buffer.alloc(1024*1024+1,65))
 await expect(env.readFile('worker','data')).rejects.toThrow(/read byte limit/)
})
it('accepts exactly one MiB by default and preserves text',async()=>{
 const {env,file}=fixture();const body='a'.repeat(1024*1024);fs.writeFileSync(file,body)
 expect(await env.readFile('worker','data')).toBe(body)
})
it('allows callers to narrow but not enlarge the default cap',async()=>{
 const {env,file}=fixture();fs.writeFileSync(file,'12345')
 await expect(env.readFile('worker','data',{maxReadBytes:4})).rejects.toThrow(/read byte limit/)
 expect(await env.readFile('worker','data',{maxReadBytes:5})).toBe('12345')
 fs.writeFileSync(file,Buffer.alloc(1024*1024+1,65))
 await expect(env.readFile('worker','data',{maxReadBytes:2*1024*1024})).rejects.toThrow(/read byte limit/)
})
it('bounds descriptor reads when a file grows after the size check',async()=>{
 const {env,file}=fixture();fs.writeFileSync(file,'short');const target=fs.statSync(file),original=fs.fstatSync,read=fs.readSync
 let stats=0,bytes=0
 vi.spyOn(fs,'fstatSync').mockImplementation(((fd:number,...args:unknown[])=>{
  const result=Reflect.apply(original,fs,[fd,...args]) as fs.Stats
  if(result.ino===target.ino && ++stats===2)fs.appendFileSync(file,Buffer.alloc(2*1024*1024,65))
  return result
 }) as typeof fs.fstatSync)
 vi.spyOn(fs,'readSync').mockImplementation(((fd:number,...args:unknown[])=>{
  const n=Reflect.apply(read,fs,[fd,...args]) as number;bytes+=n;return n
 }) as typeof fs.readSync)
 await expect(env.readFile('worker','data')).rejects.toThrow(/read byte limit/)
 expect(stats).toBeGreaterThanOrEqual(2);expect(bytes).toBeLessThanOrEqual(1024*1024+1)
})
it('rejects directories with a controlled regular-file error',async()=>{
 const {env}=fixture();await expect(env.readFile('worker','.')).rejects.toThrow(/regular file/)
})
it('refuses FIFOs before opening them',async()=>{
 const {env,file}=fixture();expect(spawnSync('mkfifo',[file]).status).toBe(0)
 const open=vi.spyOn(fs,'openSync').mockImplementation(()=>{throw new Error('unexpected FIFO open')})
 await expect(env.readFile('worker','data')).rejects.toThrow(/regular file/)
 expect(open).not.toHaveBeenCalled()
})
it('uses nonblocking open and checks descriptor type if a regular path races into a FIFO',async()=>{
 const {env,file}=fixture();fs.writeFileSync(file,'old');const open=fs.openSync
 let checked=false
 vi.spyOn(fs,'openSync').mockImplementation(((p:fs.PathLike,flags:fs.OpenMode,...args:unknown[])=>{
  if(p===file){checked=true;expect(Number(flags)&fs.constants.O_NONBLOCK).not.toBe(0);fs.unlinkSync(file);expect(spawnSync('mkfifo',[file]).status).toBe(0)}
  return Reflect.apply(open,fs,[p,flags,...args])
 }) as typeof fs.openSync)
 await expect(env.readFile('worker','data')).rejects.toThrow(/regular file/);expect(checked).toBe(true)
})
it('retains lexical traversal and symlink confinement',async()=>{
 const {env,file,dir}=fixture();fs.writeFileSync(file,'safe');fs.symlinkSync(file,path.join(dir,'link'))
 await expect(env.readFile('worker','../outside')).rejects.toThrow(/escapes workspace/)
 await expect(env.readFile('worker','link')).rejects.toThrow(/symlink/)
 expect(await env.readFile('worker','data')).toBe('safe')
})
