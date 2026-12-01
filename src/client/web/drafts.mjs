/** Backend CAS owns draft authority. Local text is an optimistic editing buffer only.
 * GET /api/workspace/drafts/:logicalKey -> {draft,revision,recovery}
 * POST same {text,expectedRevision} -> {status:'saved',draft} |
 *   {status:'conflict',current,currentRevision,candidate}
 * POST same/clear {revision}; POST same/recovery/:id/discard {}.
 * Tombstone revision is retained even when draft is null.
 */
export function createDraftController(key, transport, { onUnsavedDraft } = {}) {
  const endpoint = '/api/workspace/drafts/' + encodeURIComponent(key);
  let state = { text: '', revision: null, remoteText: '', loaded: false, dirty: false, saving: false, conflict: false, recovery: [], error: '' };
  const listeners = new Set();
  let version = 0;
  let loading = null;
  let saving = null;
  let timer;
  let conflictExpectedRevision = null;
  const update = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  async function request(suffix = '', body, { timeoutMs = 8000, keepalive = false } = {}) {
    const response = await transport.request(endpoint + suffix, { signal: AbortSignal.timeout(timeoutMs), keepalive,
      ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`Draft synchronization failed (${response.status}).`);
    return response.status === 204 ? {} : response.json();
  }
  const error = failure => { update({ error: failure.message ?? String(failure) }); onUnsavedDraft?.({ key, text: state.text, error: state.error }); };
  const api = {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    load(options) {
      if (loading) return loading;
      const initialVersion = version;
      loading = request('', undefined, options).then(result => {
        const unchanged = version === initialVersion && !state.dirty && !state.conflict;
        // Typing before initial load must CAS against the previously known revision,
        // allowing the backend to retain a conflict candidate instead of replacing text.
        update({ loaded: true, recovery: result.recovery ?? [], remoteText: result.draft?.text ?? '',
          ...(unchanged ? { text: result.draft?.text ?? '', revision: result.revision ?? null, dirty: false } : {}), error: '' });
        return state;
      }).catch(failure => { error(failure); throw failure; }).finally(() => { loading = null; });
      return loading;
    },
    setText(value) {
      const text = typeof value === 'function' ? value(state.text) : value;
      if (typeof text !== 'string') throw new TypeError('Draft must be text.');
      version++; update({ text, dirty: true, error: '' }); clearTimeout(timer);
      timer = setTimeout(() => { void api.flush().catch(() => {}); }, 300);
    },
    async flush(options) {
      clearTimeout(timer);
      if (saving) { await saving; if (state.dirty) return api.flush(options); return !state.conflict; }
      saving = (async () => {
        if (!state.loaded) await api.load(options);
        while (state.dirty) {
          const candidate = { text: state.text, version, expectedRevision: state.conflict ? conflictExpectedRevision : state.revision };
          update({ saving: true });
          const result = await request('', { text: candidate.text, expectedRevision: candidate.expectedRevision }, options);
          if (result.status === 'conflict') {
            conflictExpectedRevision = candidate.expectedRevision;
            update({ dirty: version !== candidate.version, conflict: true, revision: result.currentRevision ?? null, remoteText: result.current?.text ?? '',
              recovery: [...state.recovery.filter(item => item.id !== result.candidate.id), result.candidate], error: 'Another host changed this draft. Choose a saved version to continue.' });
            continue;
          }
          if (result.status !== 'saved' || typeof result.draft?.revision !== 'string') throw new Error('Invalid draft save response.');
          update({ conflict: false, revision: result.draft.revision, remoteText: result.draft.text, dirty: version !== candidate.version, error: '' });
        }
        return !state.conflict;
      })().catch(failure => { error(failure); throw failure; }).finally(() => { saving = null; update({ saving: false }); });
      return saving;
    },
    async prepareSend() {
      if (!await api.flush()) throw new Error('Resolve the draft conflict before sending.');
      if (state.dirty || state.conflict || !state.loaded || typeof state.revision !== 'string') throw new Error('Save the draft before sending.');
      return { text: state.text, revision: state.revision, version };
    },
    async clearSent(sent) {
      // A later local or remote edit must never be cleared with the sent version.
      if (version !== sent.version || state.revision !== sent.revision || state.text !== sent.text) return false;
      const result = await request('/clear', { revision: sent.revision });
      if (version === sent.version && state.revision === sent.revision && state.text === sent.text) {
        if (result.cleared === false) { await api.load(); return false; }
        version++; update({ text: '', dirty: false });
        await api.load();
      }
      return result.cleared !== false;
    },
    async restore(recovery) {
      if (typeof recovery?.text !== 'string') throw new Error('Invalid recovery snapshot.');
      // Apply the explicit choice immediately; subsequent typing supersedes it.
      clearTimeout(timer); version++; update({ text: recovery.text, dirty: true, conflict: false });
      const result = await request();
      update({ revision: result.revision ?? null, remoteText: result.draft?.text ?? '', loaded: true, dirty: true, conflict: false, recovery: result.recovery ?? state.recovery, error: '' });
      return api.flush();
    },
    async useSaved() {
      const initialVersion = version;
      const result = await request();
      if (version !== initialVersion) {
        update({ loaded: true, remoteText: result.draft?.text ?? '', recovery: result.recovery ?? state.recovery });
        return api.flush();
      }
      version++;
      update({ text: result.draft?.text ?? '', revision: result.revision ?? null, remoteText: result.draft?.text ?? '', loaded: true, dirty: false, conflict: false, recovery: result.recovery ?? [], error: '' });
    },
    async discard(id) {
      await request('/recovery/' + encodeURIComponent(id) + '/discard', {});
      update({ recovery: state.recovery.filter(item => item.id !== id) });
    },
    async reconnect() { await api.load(); return api.flush(); },
    release() {
      clearTimeout(timer);
      if (!state.dirty) return Promise.resolve(true);
      let deadline;
      const timeout = new Promise(resolve => { deadline = setTimeout(() => {
        onUnsavedDraft?.({ key, text: state.text, error: 'Draft flush deadline exceeded.' }); resolve(false);
      }, 1500); });
      return Promise.race([api.flush({ timeoutMs: 1500, keepalive: true }).catch(() => false), timeout])
        .finally(() => clearTimeout(deadline));
    },
  };
  return api;
}

/** Each UI factory shares controllers across its mounted composers; server remains truth. */
export function createComposerDrafts(React, transport, host = {}) {
  const controllers = new Map();
  function useComposerDraft(key) {
    if (!controllers.has(key)) controllers.set(key, createDraftController(key, transport, host));
    const controller = controllers.get(key);
    const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    React.useEffect(() => {
      void controller.load().catch(() => {});
      const flush = () => controller.release();
      const reconnect = () => void controller.reconnect().catch(() => {});
      const refresh = () => { const current = controller.getSnapshot(); if (!current.dirty && !current.saving && !current.conflict) void controller.load().catch(() => {}); };
      const poll = setInterval(refresh, 5000);
      if (typeof window !== 'undefined') { window.addEventListener('pagehide', flush); window.addEventListener('online', reconnect); window.addEventListener('focus', refresh); }
      return () => {
        clearInterval(poll);
        if (typeof window !== 'undefined') { window.removeEventListener('pagehide', flush); window.removeEventListener('online', reconnect); window.removeEventListener('focus', refresh); }
        controller.release();
      };
    }, [controller]);
    return [state.text, controller.setText, controller.clearSent, controller];
  }
  function DraftRecovery({ controller }) {
    const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const [copyNotice, setCopyNotice] = React.useState('');
    const h = React.createElement;
    const run = action => void Promise.resolve().then(action).catch(failure => setCopyNotice(failure.message));
    if (!state.error && !state.recovery.length && !state.saving) return null;
    return h('aside', { className: 'bots-draft-recovery', 'aria-label': 'Draft synchronization' },
      state.saving && h('p', { role: 'status' }, 'Saving draft…'),
      state.error && h('p', { role: 'alert' }, state.error),
      state.error && !state.conflict && h('button', { type: 'button', onClick: () => run(() => controller.reconnect()) }, 'Reconnect and save draft'),
      state.conflict && h('button', { type: 'button', onClick: () => run(() => controller.useSaved()) }, 'Use current saved draft'),
      copyNotice && h('p', { role: 'status' }, copyNotice),
      ...state.recovery.map(item => h('details', { key: item.id }, h('summary', null, 'Recoverable draft'),
        h('pre', null, item.text),
        h('button', { type: 'button', onClick: () => run(() => controller.restore(item)) }, 'Restore'),
        h('button', { type: 'button', onClick: () => run(async () => {
          if (host.copyText) await host.copyText(item.text);
          else if (globalThis.navigator?.clipboard?.writeText) await navigator.clipboard.writeText(item.text);
          else throw new Error('Select the recovery text above and copy it using your browser.');
          setCopyNotice('Draft copied.');
        }) }, 'Copy'),
        h('button', { type: 'button', onClick: () => run(() => controller.discard(item.id)) }, 'Discard recovery'))));
  }
  return { useComposerDraft, DraftRecovery, flushAll: () => Promise.all([...controllers.values()].map(controller => controller.release())) };
}

/** Shared keyboard semantics for both Bot and team composers. */
export function submitComposerOnEnter(event, enabled) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229) return false;
  event.preventDefault();
  if (enabled) event.currentTarget.form?.requestSubmit();
  return true;
}
