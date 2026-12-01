import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fetchSources, projectSource, validateUrl } from '../scripts/personal-agent-live/sources.ts'

describe('public personal-agent acceptance sources', () => {
  it('rejects credentials, local URLs, unexpected ports and hosts', () => {
    for (const url of ['http://query1.finance.yahoo.com/a', 'https://localhost/a', 'https://127.0.0.1/a', 'https://api.github.com:444/a', 'https://owner:secret@api.github.com/a', 'https://evil.example/a']) {
      expect(() => validateUrl(url)).toThrow()
    }
  })
  it('uses the latest two actual closes rather than a multi-day baseline', () => {
    const body = JSON.stringify({ chart: { result: [{ meta: { chartPreviousClose: 50, symbol: '^GSPC' }, timestamp: [1, 2, 3], indicators: { quote: [{ close: [100, null, 110] }] } }] } })
    expect(projectSource('sp500', body)).toMatchObject({ changePercent: expect.closeTo(10, 8), observations: [{ at: '1970-01-01T00:00:01.000Z', close: 100 }, { at: '1970-01-01T00:00:03.000Z', close: 110 }] })
  })
  it('does not fetch arbitrary IDs and never follows a private redirect', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }))
      await expect(fetchSources(['not-registered'], dir, transport)).rejects.toThrow()
      expect(transport).not.toHaveBeenCalled()
      const result = await fetchSources(['github'], dir, transport)
      expect(result).toMatchObject([{ available: false }])
      expect(transport).toHaveBeenCalledTimes(1)
      expect(transport.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'manual' })
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('preserves dated original evidence and marks historical X content', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const body = JSON.stringify({ html: '<blockquote>March 8, 2026</blockquote>' })
      const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
      const result = await fetchSources(['x_historical'], dir, transport)
      expect(result).toMatchObject([{ available: true, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), data: { freshness: expect.stringContaining('historical') } }])
      const files = await readdir(dir)
      expect(files).toHaveLength(1)
      expect(JSON.parse(await readFile(path.join(dir, files[0]), 'utf8'))).toMatchObject({ body, fetchedAt: expect.any(String) })
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('bounds response size and records failure without transport diagnostics', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('x'.repeat(2_000_001)))
      expect(await fetchSources(['ai_blog'], dir, transport)).toMatchObject([{ available: false }])
      transport.mockRejectedValue(new Error('secret-token'))
      expect(JSON.stringify(await fetchSources(['github'], dir, transport))).not.toContain('secret-token')
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})
