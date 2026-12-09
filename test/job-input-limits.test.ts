import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { LocalEnv } from '../src/env/local-env.ts'
it('rejects oversized child input reads before loading a full file',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'lofibot-child-read-'))
 try{
  const env=new LocalEnv(home)
  await env.writeFile('parent','large.txt','x'.repeat(1024))
  await expect(env.readFile('parent','large.txt',{maxReadBytes:16})).rejects.toThrow(/read byte limit/)
  expect(await env.readFile('parent','large.txt',{maxReadBytes:1024})).toHaveLength(1024)
 }finally{fs.rmSync(home,{recursive:true,force:true})}
})
