import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { mountDesktopClient } from './desktop.mjs';

/** The only native message is a fixed acknowledgement for the window-close
 * request. No paths, commands, credentials or arbitrary operations enter IPC.
 */
export function installStandaloneLifecycle(mounted, target = window) {
  let disposing;
  let closing;
  const dispose = () => disposing ??= Promise.resolve().then(() => mounted());
  const requestClose = () => closing ??= dispose().finally(() => {
    try { target.ipc?.postMessage('lofibot-view-closed'); } catch { /* Native timeout remains the final fallback. */ }
  }).catch(() => {});
  target.addEventListener('lofibot-close-request', requestClose);
  target.addEventListener('pagehide', () => { void dispose().catch(() => {}); }, { once: true });
  return { dispose, requestClose };
}

/** Authentication is a per-tab capability, never another business/profile store. */
function start() {
  const container = document.getElementById('app');
  if (!container) throw new Error('Client mount point missing.');
  const supplied = new URLSearchParams(location.hash.slice(1)).get('token');
  if (supplied) {
    history.replaceState(null, '', location.pathname + location.search);
    sessionStorage.setItem('lofibot-client-capability', supplied);
  }
  const token = supplied ?? sessionStorage.getItem('lofibot-client-capability');
  if (!token || token.length < 32 || token.length > 256 || !/^[\x21-\x7e]+$/.test(token)) {
    container.textContent = '请从 LofiBot 客户端或 dsh 插件重新连接。';
    return;
  }
  const transport = {
    async request(path, init = {}) {
      if (typeof path !== 'string' || !/^\/(api|v1)\//.test(path)) throw new Error('Invalid client operation.');
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + token);
      if (init.body !== undefined) headers.set('Content-Type', 'application/json');
      return fetch(path, { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    },
  };
  const mounted = mountDesktopClient(container, transport, {
    standalone: true,
    terminalFactory: options => new Terminal(options),
    closeWorkspace: () => window.close(),
  });
  installStandaloneLifecycle(mounted, window);
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try { start(); } catch {
    const container = document.getElementById('app');
    if (container) container.textContent = 'LofiBot 界面未能启动，请重新打开客户端。';
  }
}
