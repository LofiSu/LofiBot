import { createHash } from 'node:crypto'
import { HashedEmbedding, type EmbeddingPort } from './embedding.ts'

export interface HttpEmbeddingOptions {
  base: string
  model: string
  apiKey: string
  timeoutMs?: number
  dimensions?: number
  fetch?: typeof fetch
}

/** Async transport with an intentionally synchronous, bounded cache-only read port. */
export class HttpEmbedding implements EmbeddingPort {
  readonly id: string
  private readonly endpoint: string
  private readonly cache = new Map<string, readonly number[]>()
  private readonly timeout: number
  private readonly request: typeof fetch
  private learnedDimensions?: number
  constructor(private readonly options: HttpEmbeddingOptions) {
    let base: URL
    try { base = new URL(options.base) } catch { throw new Error('Invalid embedding base URL') }
    if (base.username || base.password || base.search || base.hash
      || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
      throw new Error('Embedding base must use HTTPS or loopback HTTP without credentials, query or fragment')
    }
    if (!options.model.trim() || !options.apiKey.trim()) throw new Error('Embedding model and API key are required')
    this.timeout = options.timeoutMs ?? 15_000
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 120_000) throw new Error('Invalid embedding timeout')
    if (options.dimensions !== undefined && (!Number.isInteger(options.dimensions) || options.dimensions < 1 || options.dimensions > 4096)) throw new Error('Invalid embedding dimensions')
    this.endpoint = base.href.replace(/\/$/, '') + '/embeddings'
    this.id = `openai-v1:${createHash('sha256').update(JSON.stringify([this.endpoint, options.model, options.dimensions ?? null])).digest('hex')}`
    this.request = options.fetch ?? fetch
  }
  embed(text: string): readonly number[] {
    const vector = this.cache.get(text)
    if (!vector) throw new Error('Embedding has not been prepared')
    return vector
  }
  async prepare(texts: readonly string[]): Promise<void> {
    if (texts.length > 256 || texts.reduce((sum, text) => sum + text.length, 0) > 4 * 1024 * 1024) throw new Error('Embedding preparation exceeds limit')
    const missing = [...new Set(texts)].filter(text => !this.cache.has(text))
    if (missing.some(text => text.length > 32_000)) throw new Error('Embedding text exceeds limit')
    for (let offset = 0; offset < missing.length;) {
      const batch: string[] = []
      let chars = 0
      while (offset < missing.length && batch.length < 64 && chars + missing[offset]!.length <= 128_000) {
        const text = missing[offset++]!
        batch.push(text); chars += text.length
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.timeout)
      try {
        const response = await this.request(this.endpoint, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.apiKey}` },
          body: JSON.stringify({ model: this.options.model, input: batch, ...(this.options.dimensions === undefined ? {} : { dimensions: this.options.dimensions }) }),
        })
        if (!response.ok || !response.body) throw new Error('request failed')
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > 4 * 1024 * 1024) { await reader.cancel(); throw new Error('response too large') }
          chunks.push(value)
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data?: { index: number; embedding: number[] }[] }
        if (!Array.isArray(payload.data) || payload.data.length !== batch.length) throw new Error('invalid response')
        const vectors = new Map<number, readonly number[]>()
        let dimensions = this.options.dimensions ?? this.learnedDimensions
        for (const item of payload.data) {
          const vector = item.embedding
          if (!Number.isInteger(item.index) || item.index < 0 || item.index >= batch.length || vectors.has(item.index)
            || !Array.isArray(vector) || !vector.length || vector.length > 4096
            || vector.some(n => typeof n !== 'number' || !Number.isFinite(n))) throw new Error('invalid vector')
          dimensions ??= vector.length
          if (vector.length !== dimensions) throw new Error('invalid dimensions')
          const norm = Math.hypot(...vector)
          if (!Number.isFinite(norm) || !norm) throw new Error('invalid norm')
          vectors.set(item.index, Object.freeze(vector.map(n => n / norm)))
        }
        this.learnedDimensions = dimensions
        for (let index = 0; index < batch.length; index++) {
          this.cache.set(batch[index]!, vectors.get(index)!)
          if (this.cache.size > 2048) this.cache.delete(this.cache.keys().next().value!)
        }
      } catch { throw new Error('Embedding provider request failed') } finally { clearTimeout(timer) }
    }
  }
}

export function embeddingFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingPort {
  const provider = env.LOFIBOT_EMBEDDING_PROVIDER ?? 'hashed'
  if (provider === 'hashed') return new HashedEmbedding()
  if (provider !== 'openai') throw new Error('Unknown LOFIBOT_EMBEDDING_PROVIDER')
  const base = env.LOFIBOT_EMBEDDING_BASE
  const model = env.LOFIBOT_EMBEDDING_MODEL
  const apiKey = env.LOFIBOT_EMBEDDING_API_KEY
  if (!base || !model || !apiKey) throw new Error('OpenAI embeddings require LOFIBOT_EMBEDDING_BASE, LOFIBOT_EMBEDDING_MODEL and LOFIBOT_EMBEDDING_API_KEY')
  return new HttpEmbedding({ base, model, apiKey,
    ...(env.LOFIBOT_EMBEDDING_TIMEOUT_MS === undefined ? {} : { timeoutMs: Number(env.LOFIBOT_EMBEDDING_TIMEOUT_MS) }),
    ...(env.LOFIBOT_EMBEDDING_DIMENSIONS === undefined ? {} : { dimensions: Number(env.LOFIBOT_EMBEDDING_DIMENSIONS) }),
  })
}
