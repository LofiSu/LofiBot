import { createRequire } from 'node:module';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CHANNEL = '/lofibot-client';
export const inject = ['connection'];
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });

/** Resolve only the owning built checkout/main package, never request paths. */
export async function loadClientRuntime() {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('LofiBot requires Node.js 22 or newer.');
  const roots = [fileURLToPath(new URL('../..', import.meta.url))];
  try { roots.push(path.dirname(createRequire(import.meta.url).resolve('lofibot/package.json'))); } catch { /* built checkout layout remains valid */ }
  for (const root of [...new Set(roots)]) {
    try {
      if (JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).name !== 'lofibot') continue;
      const entryPath = path.join(root, 'dist', 'cli', 'main.js');
      await access(entryPath);
      const [connector, config] = await Promise.all([
        import(pathToFileURL(path.join(root, 'dist', 'cli', 'client.js')).href),
        import(pathToFileURL(path.join(root, 'dist', 'env', 'client-config.js')).href),
      ]);
      if (typeof connector.connectClient !== 'function' || typeof config.resolveClientProfileHome !== 'function') continue;
      return { connectClient: connector.connectClient, resolveClientProfileHome: config.resolveClientProfileHome, entryPath };
    } catch { /* do not expose filesystem diagnostics or profile secrets */ }
  }
  throw new Error('Build or install the matching LofiBot main package before enabling its dsh adapter.');
}

function validDescriptor(value) {
  if (!value || value.version !== 1 || typeof value.address !== 'string' || typeof value.token !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(value.token)) return false;
  try {
    const url = new URL(value.address);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Boolean(url.port) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}

/** Trusted host seam for offline testing, not plugin/user/model configuration. */
export function createDshServer({ loadRuntime = loadClientRuntime } = {}) {
  return {
    inject,
    apply(ctx) {
      if (typeof ctx?.connection?.rpc?.handle !== 'function' || typeof ctx?.effect !== 'function') throw new Error('Unsupported dsh host: authenticated Connection RPC and Cordis effects are required.');
      let disposed = false;
      let connecting;
      const disposeRoute = ctx.connection.rpc.handle(CHANNEL, async (endpoint, payload, signal, peer) => {
        // This private, non-Typert channel is never an MCP/model tool. Only an
        // authenticated interactive owner Peer may receive bearer capability.
        if (disposed || signal?.aborted || peer?.signal?.aborted || peer?.principal?.kind !== 'owner' || peer.interactions !== 'answer') return failure('lofibot/forbidden', 'LofiBot connection requires an interactive owner client.');
        if (endpoint !== 'connect' || !payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) return failure('lofibot/invalid-request', 'Invalid LofiBot connection request.');
        try {
          connecting ??= (async () => {
            const { connectClient, resolveClientProfileHome, entryPath } = await loadRuntime();
            return connectClient(resolveClientProfileHome(), { entryPath });
          })().finally(() => { connecting = undefined; });
          const connection = await connecting;
          if (disposed || signal?.aborted || peer?.signal?.aborted) return failure('lofibot/forbidden', 'LofiBot connection was closed.');
          if (!validDescriptor(connection)) throw new Error();
          return { ok: true, value: { version: 1, address: connection.address, token: connection.token } };
        } catch { return failure('lofibot/unavailable', 'The shared LofiBot backend is unavailable. Check the selected profile and matching Node.js build.'); }
      });
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        // Unloading a view must not stop the profile's shared daemon.
        return disposeRoute?.();
      };
      ctx.effect(() => dispose, 'lofibot: private UI connection broker');
      return dispose;
    },
  };
}
export function apply(ctx) { return createDshServer().apply(ctx); }
