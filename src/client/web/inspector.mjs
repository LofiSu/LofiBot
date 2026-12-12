/** Metadata uses the explicit workspace conversation; decisions never use that scope.
 * Actions always bind to a task conversationId from tasks.snapshot and the exact
 * approval actionId returned by approvals.snapshot. All content is rendered as text.
 */
export function createInspectorController(transport) {
  let state = { tasks: [], selectedId: '', approvals: [], continuations: [], busy: false, loading: false, error: '', notice: '' };
  const listeners = new Set();
  const abort = new AbortController();
  let generation = 0;
  let disposed = false;
  const update = patch => { if (!disposed) { state = { ...state, ...patch }; for (const listener of listeners) listener(); } };
  async function command(conversationId, operation) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(conversationId)) throw new Error('Task has no valid conversation scope.');
    const requestId = crypto.randomUUID();
    const response = await transport.request('/v1/conversations/' + encodeURIComponent(conversationId) + '/requests', {
      method: 'POST', signal: abort.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, requestId, ...operation }),
    });
    if (!response.ok) throw new Error(`Task request failed (${response.status}).`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Task response is unavailable.');
    const decoder = new TextDecoder();
    let buffer = ''; let size = 0; const frames = [];
    function parse(line) {
      if (!line.trim()) return;
      const frame = JSON.parse(line);
      if (frame.version !== 1 || frame.conversationId !== conversationId || frame.requestId !== requestId) throw new Error('Task response scope did not match its request.');
      if (frame.type === 'request.error') { const failure = new Error(frame.message || 'Task request failed.'); failure.code = frame.code; throw failure; }
      frames.push(frame);
    }
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) { buffer += decoder.decode(); if (buffer.trim()) parse(buffer); break; }
        size += value.byteLength; if (size > 4 * 1024 * 1024) throw new Error('Task response exceeded the display limit.');
        buffer += decoder.decode(value, { stream: true });
        let newline; while ((newline = buffer.indexOf('\n')) >= 0) { parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1); }
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    return frames;
  }
  const selected = () => {
    const task = state.tasks.find(item => item.id === state.selectedId);
    if (!task || !task.conversationId) throw new Error('Select a task with an explicit conversation scope first.');
    return task;
  };
  const api = {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    reportError(failure) { update({ error: failure.message ?? String(failure) }); },
    async loadTasks() {
      update({ loading: true });
      try {
        const frames = await command('workspace', { type: 'tasks.list' });
        const snapshot = frames.find(frame => frame.type === 'tasks.snapshot');
        if (!Array.isArray(snapshot?.tasks)) throw new Error('Invalid task snapshot.');
        const current = snapshot.tasks.find(task => task.id === state.selectedId);
        update({ tasks: snapshot.tasks, error: '', ...(!current ? { selectedId: '', approvals: [], continuations: [] } : {}) });
      } finally { update({ loading: false }); }
    },
    async selectTask(id) {
      if (state.busy) throw new Error('Wait for the pending task action.');
      const task = state.tasks.find(item => item.id === id);
      if (!task?.conversationId) throw new Error('Task has no conversation scope.');
      generation++; update({ selectedId: id, approvals: [], continuations: [], error: '', notice: '' });
      return api.refreshApprovals();
    },
    async refreshApprovals() {
      const task = selected(); const turn = generation;
      const frames = await command(task.conversationId, { type: 'approvals.list' });
      const result = frames.find(frame => frame.type === 'approvals.snapshot');
      if (!result || !Array.isArray(result.approvals)) throw new Error('Invalid approval snapshot.');
      if (turn === generation) update({ approvals: result.approvals, continuations: result.continuations ?? [], error: '' });
    },
    async decide(approval, decision, note = '') {
      const task = selected();
      if (state.busy) throw new Error('A task action is pending.');
      const current = state.approvals.find(item => item.taskId === approval.taskId && item.approvalId === approval.approvalId && item.actionId === approval.actionId);
      if (!current || approval.taskId !== task.id || !/^act_[a-f0-9]{16}$/.test(approval.actionId) || !['approved','denied'].includes(decision)) throw new Error('Refresh the approval before deciding.');
      if (current.paused) throw new Error('Resume the task before deciding this approval.');
      if (typeof note !== 'string' || note.length > 300 || (current.requiresNote && decision === 'approved' && !note.trim())) throw new Error('Provide an answer for this approval.');
      update({ busy: true, error: '', notice: '' });
      try {
        const frames = await command(task.conversationId, { type: 'approval.decide', taskId: task.id, approvalId: approval.approvalId, actionId: approval.actionId, decision, note });
        const result = frames.find(frame => frame.type === 'approval.decided');
        if (!result) throw new Error('Approval result was not confirmed. Refresh before retrying.');
        update({ approvals: result.approvals ?? [], continuations: result.continuations ?? [], notice: result.resumeFailed ? 'Decision saved. Continuation needs a refresh.' : 'Decision saved.' });
      } catch (failure) {
        if (['approval_stale','approval_already_decided','approval_not_found'].includes(failure.code)) await api.refreshApprovals();
        update({ error: failure.message }); throw failure;
      } finally { update({ busy: false }); }
    },
    async cancelSelected() {
      const task = selected();
      if (state.busy) throw new Error('A task action is pending.');
      update({ busy: true, error: '', notice: '' });
      try {
        const result = (await command(task.conversationId, { type: 'task.cancel', taskId: task.id })).find(frame => frame.type === 'task.cancelled');
        if (!result) throw new Error('Cancellation was not confirmed.');
        update({ notice: result.state === 'already_finished' ? 'Task already finished.' : 'Cancellation requested.' });
        await api.loadTasks();
      } finally { update({ busy: false }); }
    },
    dispose() { disposed = true; generation++; abort.abort(); listeners.clear(); },
  };
  return api;
}

export function createTaskInspector(React, transport) {
  const h = React.createElement;
  function Approval({ approval, controller, busy }) {
    const [note, setNote] = React.useState('');
    const run = decision => void controller.decide(approval, decision, note).catch(controller.reportError);
    return h('article', { className: 'workspace-approval' },
      h('h3', null, approval.question || 'Approval requested'), h('pre', null, approval.action),
      h('label', null, approval.requiresNote ? 'Required answer' : 'Decision note', h('textarea', { value: note, maxLength: 300, disabled: busy, onChange: event => setNote(event.target.value) })),
      approval.paused && h('p', { role: 'status' }, 'Task paused. Resume it before deciding.'),
      h('button', { type: 'button', disabled: busy || approval.paused || (approval.requiresNote && !note.trim()), onClick: () => run('approved') }, 'Approve exact action'),
      h('button', { type: 'button', disabled: busy || approval.paused, onClick: () => run('denied') }, 'Deny'));
  }
  return function TaskInspector() {
    const ref = React.useRef(null); if (!ref.current) ref.current = createInspectorController(transport);
    const controller = ref.current; const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const task = state.tasks.find(item => item.id === state.selectedId);
    const run = action => void Promise.resolve().then(action).catch(controller.reportError);
    React.useEffect(() => { run(() => controller.loadTasks()); return () => controller.dispose(); }, []);
    return h('section', { className: 'workspace-task-inspector', 'aria-label': 'Tasks and approvals' },
      h('div', { className: 'workspace-tools' }, h('h2', null, 'Tasks'), h('button', { type: 'button', disabled: state.loading || state.busy, onClick: () => run(() => controller.loadTasks()) }, 'Refresh tasks')),
      state.error && h('p', { role: 'alert' }, state.error), state.notice && h('p', { role: 'status' }, state.notice),
      h('div', { className: 'workspace-split' },
        h('ul', { className: 'workspace-file-list', 'aria-label': 'Task list' }, ...state.tasks.map(item => h('li', { key: item.id },
          h('button', { type: 'button', disabled: state.busy || !item.conversationId, 'aria-current': item.id === state.selectedId, onClick: () => run(() => controller.selectTask(item.id)) }, item.title + ' · ' + item.state)))),
        h('article', null, !task ? h('p', null, 'Select a task to inspect its own conversation approvals.') : h(React.Fragment, null,
          h('h3', null, task.title), h('p', null, 'Conversation: ' + task.conversationId), h('p', null, 'State: ' + task.state),
          h('button', { type: 'button', disabled: state.busy, onClick: () => run(() => controller.refreshApprovals()) }, 'Refresh approvals'),
          h('button', { type: 'button', disabled: state.busy || task.state === 'finished', onClick: () => run(() => controller.cancelSelected()) }, 'Cancel task'),
          ...state.approvals.filter(approval => approval.taskId === task.id).map(approval => h(Approval, { key: approval.approvalId + ':' + approval.actionId, approval, controller, busy: state.busy })),
          ...state.continuations.filter(item => item.taskId === task.id).map(item => h('section', { key: item.approvalId }, h('p', null, 'Continuation: ' + item.state),
            ...(item.replies ?? []).map((reply, index) => h('pre', { key: index }, typeof reply === 'string' ? reply : reply.text ?? JSON.stringify(reply)))))))));
  };
}
