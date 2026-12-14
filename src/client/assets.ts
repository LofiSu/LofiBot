import { createHash } from 'node:crypto'
import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ClientAsset { body: Buffer; contentType: string }
function readAsset(root: string, name: string): Buffer {
  const fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 16_777_216) throw new Error('Invalid shared client asset.')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

/** Only build-manifest outputs are public, not the adjacent backend/profile. */
export function loadClientAssets(directory: string): ReadonlyMap<string, ClientAsset> {
  const manifest = JSON.parse(readAsset(directory, 'client-assets.json').toString('utf8')) as { version?: unknown; files?: unknown }
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > 128) throw new Error('Invalid shared client manifest.')
  const assets = new Map<string, ClientAsset>()
  let total = 0
  for (const entry of manifest.files as { name?: unknown; sha256?: unknown }[]) {
    if (!entry || typeof entry.name !== 'string' || !/^[A-Za-z0-9_-]+\.(js|css)$/.test(entry.name)
      || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || assets.has('/assets/' + entry.name)) throw new Error('Invalid shared client manifest entry.')
    const body = readAsset(directory, entry.name)
    total += body.length
    if (total > 67_108_864 || createHash('sha256').update(body).digest('hex') !== entry.sha256) throw new Error('Shared client asset integrity check failed.')
    assets.set('/assets/' + entry.name, { body, contentType: entry.name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' })
  }
  if (!assets.has('/assets/browser.js')) throw new Error('Shared client browser entry is missing.')
  const styles = [...assets.keys()].filter(name => name.endsWith('.css')).map(name => `<link rel="stylesheet" href="${name}">`).join('')
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LofiBot</title>' + styles
    + '</head><body><div id="app" role="main"></div><script type="module" src="/assets/browser.js"></script></body></html>'
  assets.set('/', { body: Buffer.from(html), contentType: 'text/html; charset=utf-8' })
  return assets
}
