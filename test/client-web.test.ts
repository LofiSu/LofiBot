import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
const entry = () => import(pathToFileURL(process.cwd() + '/src/client/web/client.mjs').href);
describe('shared client host boundary', () => {
  it('shares root identity and disposes mounts exactly once', async () => {
    const { createClientUI, mountClient } = await entry();
    const React = { createElement: (type: unknown) => ({ type }) };
    const ui = createClientUI(React, { transport: { request: async () => new Response('{}') }, host: {} });
    const rendered: unknown[] = [];
    let disposed = 0;
    const renderer = { createRoot: () => ({ render: (node: unknown) => rendered.push(node), unmount: () => disposed++ }) };
    const a = mountClient({}, renderer, React, ui);
    const b = mountClient({}, renderer, React, ui);
    expect(rendered).toEqual([{ type: ui.ClientRoot }, { type: ui.ClientRoot }]);
    await Promise.all([a(), a(), b()]);
    expect(disposed).toBe(2);
  });
  it('preserves injected request receiver and arguments', async () => {
    const { createClientUI } = await entry();
    const calls: unknown[] = [];
    const transport = { request(path: string, init: unknown) { calls.push([this, path, init]); return Promise.resolve(new Response('{}')); } };
    const ui = createClientUI({ createElement() {} }, { transport, host: {} });
    await ui.request('/api/bots', { method: 'GET' });
    expect(calls).toEqual([[transport, '/api/bots', { method: 'GET' }]]);
  });
});

it('unloads adapter registrations and its speech polling listener once', async () => {
  const { mountDshClient } = await import(pathToFileURL(process.cwd() + '/integrations/deepseek-harness/client.mjs').href);
  const { vi } = await import('vitest');
  vi.useFakeTimers();
  try {
    const slots: unknown[] = [];
    let removed = 0;
    const adapter = mountDshClient({
      get: () => undefined,
      layout: { selectPanel() {} },
      slots: { inject: (_name: string, register: () => void) => { register(); return () => removed++; },
        register: (entry: unknown, component: unknown) => slots.push([entry, component]) },
    }, { createElement() {} }, { request: async () => new Response('{}') });
    expect(slots).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);
    adapter.dispose(); adapter.dispose();
    expect(removed).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('loads workbench inventories through the transport and removes global listeners', async () => {
  const { createClientUI } = await entry();
  const { vi } = await import('vitest');
  const effects: (() => void | (() => void))[] = [];
  const calls: string[] = [];
  const listeners = new Map<string, unknown>();
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: (name: string, callback: unknown) => listeners.set(name, callback),
    removeEventListener: (name: string) => listeners.delete(name),
  });
  const React = {
    createElement: (tag: unknown, props: unknown, ...children: unknown[]) => ({ tag, props, children }),
    useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial: unknown) => ({ current: initial }),
    useId: () => 'test',
    useLayoutEffect() {},
    useEffect: (effect: () => void | (() => void)) => effects.push(effect),
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  };
  try {
    const ui = createClientUI(React, { host: { standalone: true }, transport: {
      async request(path: string) { calls.push(path); return Response.json({ bots: [], devices: [], teams: [] }); },
    } });
    ui.BotWorkbench();
    const cleanups = effects.map(effect => effect());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toContain('/api/bots?view=profiles');
    expect(listeners.has('keydown')).toBe(true);
    for (const cleanup of cleanups.reverse()) if (typeof cleanup === 'function') cleanup();
    expect(listeners.size).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it('retains WAV encoding and audio transport conversion for voice input', async () => {
  const voice = await import(pathToFileURL(process.cwd() + '/src/client/web/voice-recording.mjs').href);
  const wave = voice.encodeBotsWave(new Float32Array([0, 0.5, -0.5]));
  expect(new TextDecoder().decode(wave.slice(0, 4))).toBe('RIFF');
  expect(wave.length).toBe(50);
  expect(voice.botsAudioBase64(new Uint8Array([65, 66, 67]))).toBe('QUJD');
});
