import { createClientUI } from '../../src/client/web/client.mjs';
import * as Xterm from '@xterm/xterm';

/** dsh speech is deliberately confined to this host adapter. */
export function createSpeechBridge(ctx) {
  let speechSnapshot = null;
  const speechListeners = new Set();
  const subscribeSpeech = listener => {
    speechListeners.add(listener);
    return () => speechListeners.delete(listener);
  };
  const readSpeech = () => speechSnapshot;
  const publishSpeech = snapshot => {
    speechSnapshot = snapshot;
    for (const listener of speechListeners) listener();
  };
  const dispose = (() => {
    let disposed = false;
    let stream;
    function connectSpeech() {
      if (disposed) return;
      if (!speechListeners.size) {
        if (stream) {
          const idleStream = stream;
          stream = undefined;
          publishSpeech(null);
          void Promise.resolve(idleStream.dispose()).catch(() => {});
        }
        return;
      }
      if (stream) return;
      const remote = ctx.get('remote');
      if (!remote?.$stream || !ctx.get('remote.speech')) return;
      const current = remote.$stream({
        name: 'Bots speech readiness',
        open: signal => {
          const speech = ctx.get('remote.speech');
          if (!speech) throw new Error('Speech service unavailable');
          return speech.follow(signal);
        },
        ended: () => new Error('Speech readiness ended'),
        carrierFailed: () => { if (!disposed && stream === current) publishSpeech(null); },
      });
      stream = current;
      void (async () => {
        try {
          for await (const item of current) {
            if (disposed || stream !== current) break;
            if (!speechSnapshot) {
              const speech = ctx.get('remote.speech');
              if (!speech) break;
              publishSpeech({ catalog: item.value, remote: speech });
            } else {
              publishSpeech({ ...speechSnapshot, catalog: item.value });
            }
            item.accept();
          }
        } finally {
          if (stream === current) {
            stream = undefined;
            if (!disposed) publishSpeech(null);
            await current.dispose();
          }
        }
      })().catch(() => {});
    }
    const timer = setInterval(connectSpeech, 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
      publishSpeech(null);
      const closing = stream;
      stream = undefined;
      return closing?.dispose();
    };
  })();
  return { subscribe: subscribeSpeech, getSnapshot: readSpeech, dispose };
}

/** dsh supplies its React instance, request transport and optional native capabilities. */
export function mountDshClient(ctx, React, transport, capabilities = {}) {
  const speech = createSpeechBridge(ctx);
  const ui = createClientUI(React, { transport, host: {
    ...capabilities, speech,
    openWorkspace: () => ctx.layout.selectPanel('dsh-super-bot'),
    closeWorkspace: () => ctx.layout.selectPanel('ds-super-agent'),
    pluginNavigation: ctx.get?.('pluginNavigation'),
  } });
  const disposers = [];
  for (const [name, entry, component] of [
    ['sidebar.panellist', { id: 'dsh-super-bot', order: 6, label: () => 'Bots' }, ui.BotIcon],
    ['shell.overlay', { id: 'dsh-bot-plugin-return' }, ui.PluginReturn],
    ['main', { key: 'dsh-super-bot' }, ui.ClientRoot],
  ]) {
    const dispose = ctx.slots.inject(name, () => ctx.slots.register({ name, ...entry }, component));
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  let closing;
  return { ...ui, dispose() {
    if (closing) return closing;
    let finished;
    closing = new Promise(resolve => { finished = resolve; });
    const cleanups = [...disposers.reverse(), () => speech.dispose(), () => ui.dispose()].map(dispose => {
      try { return dispose(); } catch (error) { return Promise.reject(error); }
    });
    void Promise.allSettled(cleanups).then(() => finished());
    return closing;
  } };
}

/** Validate before attaching any bearer header; tokens never enter URLs/storage. */
export function validateConnection(value) {
  if (!value || value.version !== 1 || typeof value.address !== 'string' || typeof value.token !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(value.token)) throw new Error('Invalid local LofiBot connection.');
  let url;
  try { url = new URL(value.address); } catch { throw new Error('Invalid local LofiBot connection.'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid local LofiBot connection.');
  return { address: url.origin, token: value.token };
}

/** Transport capability lives only in this plugin closure and refreshes via
 * authenticated host RPC after backend/host connection generations change. */
export function createDshTransport(ctx, { fetch: send = globalThis.fetch } = {}) {
  if (typeof ctx?.connection?.rpc?.call !== 'function' || ctx.connection.isLoopback !== true || typeof send !== 'function') throw new Error('Unsupported dsh host: local authenticated Connection RPC is required.');
  const lifetime = new AbortController();
  let connection;
  let connecting;
  let disposed = false;
  const reset = () => { connection = undefined; };
  const unsubscribe = typeof ctx.on === 'function' ? ctx.on('connection/reset', reset) : undefined;
  async function discover(signal) {
    lifetime.signal.throwIfAborted();
    connecting ??= (async () => {
      const result = await ctx.connection.rpc.call('/lofibot-client', 'connect', {}, lifetime.signal);
      if (!result?.ok) throw new Error('The shared LofiBot backend is unavailable.');
      return validateConnection(result.value);
    })().finally(() => { connecting = undefined; });
    const next = await connecting;
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    connection = next;
    return next;
  }
  return {
    async request(operation, init = {}) {
      lifetime.signal.throwIfAborted();
      if (typeof operation !== 'string' || !/^\/(api|v1)\//.test(operation) || operation.includes('\\') || operation.includes('#')) throw new Error('Invalid client operation.');
      const signal = init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal;
      signal.throwIfAborted();
      const method = String(init.method ?? 'GET').toUpperCase();
      for (let attempt = 0; attempt < 2; attempt++) {
        const current = connection ?? await discover(signal);
        const url = new URL(operation, current.address);
        if (url.origin !== current.address || !/^\/(api|v1)\//.test(url.pathname)) throw new Error('Invalid client operation.');
        const headers = new Headers(init.headers);
        headers.set('Authorization', 'Bearer ' + current.token);
        if (init.body !== undefined) headers.set('Content-Type', 'application/json');
        let response;
        try {
          response = await send(url.href, { ...init, method, headers, signal, credentials: 'omit', cache: 'no-store', redirect: 'error' });
        } catch {
          reset(); signal.throwIfAborted();
          // A lost mutation response is ambiguous: never replay it automatically.
          if (attempt === 0 && ['GET', 'HEAD'].includes(method)) continue;
          throw new Error('The shared LofiBot backend disconnected. Reconnect before retrying.');
        }
        if (response.status === 401 && attempt === 0) { await response.body?.cancel(); reset(); continue; }
        return response;
      }
      throw new Error('The shared LofiBot backend is unavailable.');
    },
    dispose() { if (disposed) return; disposed = true; lifetime.abort(); connection = undefined; unsubscribe?.(); },
  };
}

/** View resources clean up while their authenticated transport is still live.
 * Host effects may ignore the returned promise: timeout/errors are handled here,
 * and the capability is always revoked after the bounded cleanup window.
 */
export function createDshDisposer({ mounted, transport, style, timeoutMs = 5000 }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw new Error('Invalid cleanup deadline.');
  let closing;
  return () => {
    if (closing) return closing;
    closing = (async () => {
      let deadline;
      try {
        await Promise.race([
          Promise.resolve().then(() => mounted.dispose()),
          new Promise(resolve => { deadline = setTimeout(resolve, timeoutMs); }),
        ]);
      } catch { /* Cleanup failure cannot become an unhandled host-effect rejection. */ }
      finally {
        clearTimeout(deadline);
        try { style?.remove(); } catch { /* Capability must still be revoked. */ }
        try { transport.dispose(); } catch { /* Final local revocation is best effort. */ }
      }
    })();
    return closing;
  };
}

/** Actual installed dsh ModuleLoader contract (0.2.2-rc.5). React comes from
 * the host; the same source UI and xterm implementation are built for both hosts. */
export function registerDshPlugin(loader, { Terminal, terminalStyles } = {}) {
  if (typeof loader?.load !== 'function') throw new Error('Unsupported dsh host: ModuleLoader is unavailable.');
  loader.load({
    id: '@lofibot/dsh-client',
    factory(require) {
      const React = require('react');
      if (typeof React?.createElement !== 'function') throw new Error('Unsupported dsh host: host React is unavailable.');
      return {
        inject: ['slots', 'locale', 'layout', 'connection'],
        apply(ctx) {
          if (typeof ctx?.effect !== 'function' || typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function' || typeof ctx?.layout?.selectPanel !== 'function') throw new Error('Unsupported dsh host: slots, layout and Cordis effects are required.');
          if (typeof Terminal !== 'function' || typeof terminalStyles !== 'string' || !terminalStyles || !globalThis.document?.head) throw new Error('Build the complete LofiBot dsh assets, including terminal styles, before enabling this plugin.');
          const transport = createDshTransport(ctx);
          const style = document.createElement('style');
          style.textContent = terminalStyles;
          document.head.appendChild(style);
          let mounted;
          try { mounted = mountDshClient(ctx, React, transport, { terminalFactory: options => new Terminal(options) }); }
          catch (error) { style.remove(); transport.dispose(); throw error; }
          const dispose = createDshDisposer({ mounted, transport, style });
          ctx.effect(() => dispose, 'lofibot: shared client UI');
          return dispose;
        },
      };
    },
  });
}

// Build the dsh entry as a classic self-contained IIFE. Inline the exact xterm
// stylesheet from the installed shared dependency through the build define.
if (typeof window !== 'undefined') {
  registerDshPlugin(window.__ModuleLoader__, {
    Terminal: Xterm.Terminal,
    terminalStyles: typeof __LOFIBOT_XTERM_CSS__ === 'string' ? __LOFIBOT_XTERM_CSS__ : undefined,
  });
}
