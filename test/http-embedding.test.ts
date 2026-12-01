import { SessionMemory } from '../src/memory/tools.ts'
import { workerSessionId } from '../src/harness/session.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store/sqlite.ts'
import { MemoryNotes } from '../src/memory/notes.ts'
import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { embeddingFromEnv, HttpEmbedding } from '../src/memory/http-embedding.ts'

const options = { base: 'https://example.test/v1', model: 'model', apiKey: 'private-key' }
describe('HTTP embeddings', () => {
  it('uses offline defaults and rejects incomplete explicit configuration', () => {
    expect(embeddingFromEnv({}).id).toContain('hashed')
    expect(() => embeddingFromEnv({ LOFIBOT_EMBEDDING_PROVIDER: 'openai' })).toThrow('require')
    expect(() => new HttpEmbedding({ ...options, base: 'http://example.test' })).toThrow('HTTPS')
  })
  it('normalizes indexed responses, batches and caches without exposing credentials in identity', async () => {
    let calls = 0
    const provider = new HttpEmbedding({ ...options, fetch: async (_url, init) => {
      calls++
      expect(init?.redirect).toBe('error')
      const input = JSON.parse(String(init?.body)).input as string[]
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [3, 4] })).reverse() })
    } })
    expect(() => provider.embed('hello')).toThrow('prepared')
    await provider.prepare(['hello', 'world'])
    await provider.prepare(['hello'])
    expect(calls).toBe(1)
    expect(provider.embed('hello')).toEqual([0.6, 0.8])
    expect(provider.id).not.toContain('private-key')
  })
  it('rejects malformed vectors and masks transport errors', async () => {
    const provider = new HttpEmbedding({ ...options, fetch: async () => Response.json({ data: [{ index: 0, embedding: [0, 0] }] }) })
    await expect(provider.prepare(['hello'])).rejects.toThrow('provider request failed')
    expect(() => provider.embed('hello')).toThrow('prepared')
    const failed = new HttpEmbedding({ ...options, fetch: async () => { throw new Error(options.apiKey) } })
    await expect(failed.prepare(['hello'])).rejects.toThrow('Embedding provider request failed')
  })
  it('prepares only scoped redacted changes and reuses persisted vectors across providers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'http-embeddings-'))
    const store = new Store(home)
    const sent: string[][] = []
    const make = () => new HttpEmbedding({ ...options, fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body)).input as string[]
      sent.push(input)
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
    } })
    const notes = (embedding: HttpEmbedding) => new MemoryNotes(store, text => text.replaceAll('secret', '[redacted]'), { embedding })
    try {
      const first = notes(make())
      first.execute('scope-a', { command: 'create', path: '/memories/a.md', file_text: 'alpha secret' })
      first.execute('scope-a', { command: 'create', path: '/memories/b.md', file_text: 'beta' })
      first.execute('scope-b', { command: 'create', path: '/memories/private.md', file_text: 'other scope' })
      await first.prepareIndex('scope-a', 'question secret')
      first.readIndex('scope-a', 'question secret')
      expect(sent.flat().join(' ')).not.toContain('other scope')
      expect(sent.flat().join(' ')).not.toContain('secret')
      first.execute('scope-a', { command: 'str_replace', path: '/memories/a.md', old_str: 'alpha', new_str: 'updated' })
      const restarted = notes(make())
      await restarted.prepareIndex('scope-a', 'new question')
      restarted.readIndex('scope-a', 'new question')
      expect(sent[1]).toEqual(['/memories/a.md\nupdated [redacted]', 'new question'])
    } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
  })
  it('bounds large valid notes without disabling semantic recall of other notes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'http-embedding-large-'))
    const store = new Store(home)
    const sent: string[][] = []
    const provider = new HttpEmbedding({ ...options, fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body)).input as string[]
      sent.push(input)
      return Response.json({ data: input.map((text, index) => ({ index,
        embedding: text.startsWith('/memories/large.md') ? [0, 1] : [1, 0],
      })) })
    } })
    try {
      const notes = new MemoryNotes(store, text => text, { embedding: provider })
      notes.execute('scope', { command: 'create', path: '/memories/large.md', file_text: Array.from({ length: 65 }, () => 'x'.repeat(999)).join('\n') })
      notes.execute('scope', { command: 'create', path: '/memories/small.md', file_text: 'Departure is postponed until Friday.' })
      await notes.prepareIndex('scope', 'When will the vessel sail?')
      const result = notes.readIndex('scope', 'When will the vessel sail?')
      expect(result).toContain('Departure is postponed until Friday.')
      expect(sent[0]!.find(text => text.startsWith('/memories/large.md'))).toHaveLength(24_000)
      // A tail-only edit still invalidates the full-source digest, despite an identical prefix.
      notes.execute('scope', { command: 'insert', path: '/memories/large.md', insert_line: 65, insert_text: 'tail edit' })
      // A fresh provider simulates reopening: the changed full source must be prepared again.
      const reopened = new MemoryNotes(store, text => text, { embedding: new HttpEmbedding({ ...options, fetch: async (_url, init) => {
        const input = JSON.parse(String(init?.body)).input as string[]
        sent.push(input)
        return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
      } }) })
      await reopened.prepareIndex('scope', 'Another question')
      expect(sent[1]!.filter(text => text.startsWith('/memories/'))).toHaveLength(1)
      expect(sent[1]![0]).toHaveLength(24_000)
    } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
  })
  it('rechecks source contents and Worker authorization after asynchronous preparation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'http-embedding-race-'))
    const store = new Store(home)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const provider = new HttpEmbedding({ ...options, fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body)).input as string[]
      await pending
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
    } })
    try {
      const session = { role: 'worker' as const, sessionId: workerSessionId('ticket'), ticketId: 'ticket' }
      store.putDoc('ticket', 'ticket', { memoryThreadKeys: ['a'], threadKeys: ['a'] })
      const memory = new SessionMemory(store, text => text, { embedding: provider })
      memory.execute(session, { command: 'create', path: '/memories/a.md', file_text: 'obsolete content' })
      const result = memory.indexAsync(session, 'unrelated query')
      store.putDoc('ticket', 'ticket', { memoryThreadKeys: ['a'], threadKeys: ['b'] })
      release()
      expect(await result).toBeUndefined()
      expect(memory.index(session, 'obsolete')).toBeUndefined()
      const notes = new MemoryNotes(store, text => text, { embedding: provider })
      notes.execute('source', { command: 'create', path: '/memories/a.md', file_text: 'obsolete content' })
      await notes.prepareIndex('source', 'unrelated query')
      notes.execute('source', { command: 'delete', path: '/memories/a.md' })
      expect(notes.readIndex('source', 'unrelated query')).toBeUndefined()
    } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
  })
  it('sends a real loopback HTTP request and enforces timeout', async () => {
    const received: unknown[] = []
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      received.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }))
    })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    try {
      const address = server.address() as { port: number }
      const provider = new HttpEmbedding({ ...options, base: `http://127.0.0.1:${address.port}/v1` })
      await provider.prepare(['wire input'])
      expect(received).toEqual([{ path: '/v1/embeddings', auth: 'Bearer private-key', body: { model: 'model', input: ['wire input'] } }])
      expect(provider.embed('wire input')).toHaveLength(2)
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
    const timeout = new HttpEmbedding({ ...options, timeoutMs: 1, fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('abort')))
    }) })
    await expect(timeout.prepare(['hello'])).rejects.toThrow('provider request failed')
  })
})
