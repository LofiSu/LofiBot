import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { LocalEnv } from '../src/env/local-env.ts'

function hasMediaTools(): boolean {
  try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true }
  catch { return false }
}

test.skipIf(!hasMediaTools())('inspect_video decodes a workspace MP4 and rejects path escapes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-video-inspect-'))
  const source = path.join(home, 'source')
  fs.mkdirSync(source)
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=16x16:r=1:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(source, 'sample.mp4')])
  execFileSync('git', ['init', '-q', source])
  execFileSync('git', ['-C', source, 'add', 'sample.mp4'])
  execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'fixture'])
  try {
    const env = new LocalEnv(path.join(home, 'workspaces'), { sourceRepo: source })
    const result = await env.inspectVideo('worker_video', 'sample.mp4')
    expect(result.decoded).toBe(true)
    expect(result.probe).toMatchObject({ streams: [{ codec_name: 'h264', width: 16, height: 16 }] })
    await expect(env.inspectVideo('worker_video', '../sample.mp4')).rejects.toThrow(/escapes workspace/)
    await expect(env.inspectVideo('worker_video', 'sample.txt')).rejects.toThrow(/requires a workspace-relative .mp4/)
    fs.symlinkSync('/etc/passwd', path.join(home, 'workspaces', 'worker_video', 'outside.mp4'))
    await expect(env.inspectVideo('worker_video', 'outside.mp4')).rejects.toThrow(/symlink/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
