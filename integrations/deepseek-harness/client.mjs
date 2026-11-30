import { createClientUI } from '../../src/client/web/client.mjs';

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
  let disposed = false;
  return { ...ui, dispose() {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.reverse()) dispose();
    return speech.dispose();
  } };
}
