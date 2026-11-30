/** Shared bounded history projection. Cursors remain opaque; text continuation
 * offsets are the server's NEXT UTF-16 index, scoped by immutable content version.
 */
function mergeTurn(old, incoming) {
  if (!old) return { ...incoming, localPending: incoming.localPending === true };
  // A slow poll must not replace an already accepted final result with running data.
  if (old.status !== 'running' && incoming.status === 'running') return old;
  const result = { ...old, ...incoming, localPending: incoming.localPending === true };
  for (const field of ['reply', 'prompt']) {
    const version = field + 'Version';
    if (old[version] && old[version] === incoming[version] && typeof old[field] === 'string' && old[field].length > (incoming[field]?.length ?? 0)) {
      for (const key of [field, field + 'Offset', field + 'Truncated', version]) result[key] = old[key];
    }
  }
  if (result.status !== 'running') { delete result.preview; delete result.previewTruncated; }
  return result;
}
function mergePages(current, incoming) {
  const merged = new Map(current.map(turn => [turn.id, turn]));
  for (const turn of incoming) merged.set(turn.id, mergeTurn(merged.get(turn.id), turn));
  // Match the backend's stable order, including timestamp ties and overlapping
  // catch-up pages. A page is not necessarily older than every loaded message.
  return [...merged.values()].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id));
}

export function createHistoryController({ botId, transport }) {
  const endpoint = '/api/bots/' + encodeURIComponent(botId) + '/turns';
  const abort = new AbortController(); const listeners = new Set(); const chunks = new Map();
  let state = { turns: [], ready: false, before: null, hasMore: false, loadingOlder: false, olderPageVersion: 0, loadingChunks: {}, error: '' };
  let disposed = false, firstLoaded = false, latest = null, timer = null, polling = null;
  let latestPageIds = new Set();
  const update = patch => { if (!disposed) { state = { ...state, ...patch }; for (const listener of listeners) listener(); } };
  const fail = error => { if (!disposed && error.name !== 'AbortError') update({ error: error.message }); };
  async function request(path, signal) {
    const response = await transport.request(path, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]) });
    if (!response.ok) {
      const error = new Error(response.status === 409 ? 'The saved text changed. Refresh history before loading more.' : `Could not load conversation history (${response.status}).`); error.status = response.status; throw error;
    }
    return response.json();
  }
  const api = {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    loadLatest(signal) {
      if (latest) return latest;
      latest = request(endpoint, signal).then(async result => {
        if (!Array.isArray(result.turns)) throw new Error('Invalid conversation history response.');
        const previousPageIds = latestPageIds;
        const newPageIds = new Set(result.turns.map(turn => turn.id));
        update({ turns: mergePages(state.turns, result.turns), ready: true, error: '',
          // This cursor describes the oldest loaded boundary, not the latest
          // poll's page boundary. Polling must not reset already loaded history.
          ...(!firstLoaded ? { before: result.before ?? null, hasMore: result.hasMore === true } : {}) });
        if (firstLoaded && !result.turns.some(turn => previousPageIds.has(turn.id))) {
          // A backgrounded host can miss more than one bounded page. Walk back
          // to the previous *server page*, not an optimistic/POST-accepted row,
          // so newer receipts cannot conceal unseen messages in the seam.
          let page = result;
          const cursors = new Set();
          while (page.hasMore && !page.turns.some(turn => previousPageIds.has(turn.id))) {
            if (disposed || signal?.aborted) return;
            if (typeof page.before !== 'string' || !page.before || cursors.has(page.before)) throw new Error('History cursor did not advance.');
            cursors.add(page.before);
            page = await request(endpoint + '?' + new URLSearchParams({ before: page.before }), signal);
            if (!Array.isArray(page.turns)) throw new Error('Invalid conversation history response.');
            if (disposed || signal?.aborted) return;
            update({ turns: mergePages(state.turns, page.turns), error: '' });
          }
        }
        latestPageIds = newPageIds; firstLoaded = true;
      }).catch(error => { fail(error); throw error; }).finally(() => { latest = null; });
      return latest;
    },
    async loadOlder() {
      if (!state.hasMore || !state.before || state.loadingOlder) return;
      const cursor = state.before; update({ loadingOlder: true });
      try {
        const result = await request(endpoint + '?' + new URLSearchParams({ before: cursor }));
        if (!Array.isArray(result.turns) || (result.hasMore && (!result.before || result.before === cursor))) throw new Error('History cursor did not advance.');
        update({ olderPageVersion: state.olderPageVersion + 1, turns: mergePages(state.turns, result.turns), before: result.before ?? null, hasMore: result.hasMore === true, error: '' });
      } catch (error) { fail(error); throw error; }
      finally { update({ loadingOlder: false }); }
    },
    acceptTurn(turn) { update({ turns: mergePages(state.turns, [turn]), error: '' }); },
    addPending(turn) { api.acceptTurn({ ...turn, status: 'running', localPending: true, createdAt: new Date().toISOString() }); },
    loadRemainder(id, field = 'reply') {
      if (!['reply','prompt'].includes(field)) return Promise.reject(new Error('Invalid conversation text field.'));
      const key = id + ':' + field; if (chunks.has(key)) return chunks.get(key);
      const promise = (async () => {
        update({ loadingChunks: { ...state.loadingChunks, [key]: true } });
        while (!disposed) {
          const current = state.turns.find(turn => turn.id === id);
          if (!current || !current[field + 'Truncated']) break;
          const offset = current[field + 'Offset'], version = current[field + 'Version'];
          if (!Number.isSafeInteger(offset) || offset < 0 || typeof version !== 'string') throw new Error('This text preview has no valid continuation. Refresh history.');
          const query = new URLSearchParams({ offset: String(offset), version, ...(field === 'prompt' ? { field } : {}) });
          const result = await request(endpoint + '/' + encodeURIComponent(id) + '/reply?' + query);
          if (disposed) return;
          const latestTurn = state.turns.find(turn => turn.id === id);
          if (latestTurn?.[field + 'Version'] !== version || result.replyVersion !== version) throw new Error('The saved text changed. Refresh history before loading more.');
          if (typeof result.text !== 'string' || (result.nextOffset !== null && (!Number.isSafeInteger(result.nextOffset) || result.nextOffset !== offset + result.text.length || result.nextOffset <= offset))) throw new Error('Text continuation did not advance.');
          const next = { ...latestTurn, [field]: (latestTurn[field] ?? '') + result.text, [field + 'Offset']: result.nextOffset ?? offset + result.text.length, [field + 'Truncated']: result.nextOffset !== null };
          update({ turns: state.turns.map(turn => turn.id === id ? next : turn), error: '' });
          if (result.nextOffset === null) break;
        }
      })().catch(error => { fail(error); throw error; }).finally(() => { chunks.delete(key); const loadingChunks = { ...state.loadingChunks }; delete loadingChunks[key]; update({ loadingChunks }); });
      chunks.set(key, promise); return promise;
    },
    startPolling() {
      if (polling || disposed) return;
      const current = new AbortController(); polling = current;
      const poll = async () => {
        try { await api.loadLatest(current.signal); } catch { /* visible error; retry while this projection remains live */ }
        finally { if (!disposed && polling === current && !current.signal.aborted) timer = setTimeout(poll, 800); }
      }; void poll();
    },
    stopPolling() { clearTimeout(timer); polling?.abort(); polling = null; },
    dispose() { if (disposed) return; disposed = true; api.stopPolling(); abort.abort(); listeners.clear(); },
  };
  return api;
}

/** Preserve the visible message rather than unrelated live output below it. */
export function captureHistoryAnchor(viewport) {
  if (!viewport) return null;
  const top = viewport.getBoundingClientRect?.().top ?? 0;
  const node = [...(viewport.querySelectorAll?.('[data-turn-id]') ?? [])].find(item => item.getBoundingClientRect().bottom > top);
  return { height: viewport.scrollHeight, top: viewport.scrollTop, id: node?.dataset.turnId,
    offset: node ? node.getBoundingClientRect().top - top : null };
}
export function restoreHistoryAnchor(viewport, anchor) {
  if (!viewport || !anchor) return;
  const node = [...(viewport.querySelectorAll?.('[data-turn-id]') ?? [])].find(item => item.dataset.turnId === anchor.id);
  if (node && anchor.offset !== null) viewport.scrollTop += node.getBoundingClientRect().top - (viewport.getBoundingClientRect?.().top ?? 0) - anchor.offset;
  else viewport.scrollTop = anchor.top + viewport.scrollHeight - anchor.height;
}
