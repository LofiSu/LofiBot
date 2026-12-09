import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { createAgentTracing } from '../src/harness/tracing.ts'

// Opt-in: point LOFIBOT_DEEPEVAL_PYTHON at a Python with `deepeval` installed.
// Offline checks must not depend on it, so the suite skips when it is unset.
const python = process.env.LOFIBOT_DEEPEVAL_PYTHON
const script = path.resolve('scripts/deepeval/export_trace.py')

it.skipIf(!python)('exports a real tracer journal as DeepEval test case and trace that DeepEval can reload', async () => {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-de-raw-'))
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-de-out-'))
  const tracer = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, new InMemorySpanExporter(), { rawDir })!
  try {
    let id = ''
    await tracer.run('inbox.accept', 'CHAIN', {}, { text: '盘点今日收盘' }, async () => {
      id = tracer.carrier()!.traceId
      await tracer.run('agent.turn', 'CHAIN', { 'lofibot.role': 'worker' }, {}, async () => {
        await tracer.run('model.complete', 'LLM', { 'llm.model_name': 'm1', 'llm.token_count.prompt': 100, 'llm.token_count.completion': 20 },
          { tools: [{ name: 'web_fetch' }] }, async () => ({ text: 'x' }))
        await tracer.run('tool.invoke', 'TOOL', { 'tool.name': 'web_fetch' }, { url: 'https://example.com' }, async () => ({ ok: true }))
        await tracer.run('tool.invoke', 'TOOL', { 'tool.name': 'bash' }, { command: 'cat /etc/hosts' }, async () => { throw new Error('EACCES absolute path rejected') }).catch(() => undefined)
        await tracer.run('tool.invoke', 'TOOL', { 'tool.name': 'reply_user' }, { text: '日报已生成' }, async () => ({ sent: true }))
      })
    })
    await tracer.flush()
    // Untrusted data stays in its own directory; the script lives elsewhere and gets paths as arguments.
    const run = spawnSync(python!, ['-I', script, rawDir, out, id], { encoding: 'utf8', env: { ...process.env, DEEPEVAL_TELEMETRY_OPT_OUT: 'YES' } })
    expect(run.status, run.stderr).toBe(0)
    const result = JSON.parse(fs.readFileSync(path.join(out, `${id}.deepeval.json`), 'utf8'))
    expect(result.test_case.input).toBe('盘点今日收盘')
    expect(result.test_case.actualOutput).toBe('日报已生成')
    expect(result.test_case.toolsCalled.map((call: { name: string }) => call.name)).toEqual(['web_fetch', 'bash', 'reply_user'])
    expect(result.test_case.toolsCalled[1].output.error).toContain('EACCES')
    expect(result.test_case.inputTokenCount).toBe(100)
    expect(result.trace.status).toBe('ERRORED')
    expect(result.lofibot).toMatchObject({ error_count: 1, first_error: expect.stringContaining('EACCES'), owner_reply_sent: true, usage_complete: true })
    // Typed span facts survive DeepEval's BaseSpan-only loader through metadata.
    const flat = (span: { children?: unknown[] }): Array<Record<string, any>> => [span as Record<string, any>, ...(span.children ?? []).flatMap(child => flat(child as { children?: unknown[] }))]
    const llm = flat(result.trace.root_spans[0]).find(span => span.metadata?.['lofibot.span_type'] === 'llm')!
    expect(llm.metadata['lofibot.input_tokens']).toBe(100)
  } finally {
    await tracer.shutdown()
    fs.rmSync(rawDir, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true })
  }
})
