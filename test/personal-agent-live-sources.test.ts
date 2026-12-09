import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fetchSources, projectSource, sources, validateUrl } from '../scripts/personal-agent-live/sources.ts'

describe('public personal-agent acceptance sources', () => {
  it('projects a dated secondary exchange calendar without claiming official verification', () => {
    const html = '<h1>沪深交易所发布2026年部分节假日休市安排</h1><p>转自：新华财经</p><p>上交所、深交所分别发布2026年部分节假日休市安排</p><p>一、休市安排 （一）元旦：1月1日至1月3日休市。二、有关清算事宜</p>'
    expect(projectSource('sse_calendar_reprint', html)).toMatchObject({ year: 2026, sourceClass: 'secondary-republication', holidayArrangements: expect.stringContaining('元旦'), limitation: expect.stringContaining('does not verify') })
    expect(() => projectSource('sse_calendar_reprint', html.replace('二、有关清算事宜', ''))).toThrow(/incomplete/)
  })
  it('extracts dated Tencent-category sector leaders and laggards from a public fallback page', () => {
    const rows = Array.from({ length: 10 }, (_, index) => `<tr><td><span title="行业${index} 涨跌幅 ${5 - index}%"></span><small>pt0180${String(index).padStart(4, '0')}</small></td></tr>`).join('')
    const html = `<p>12/04 15:01 收盘</p><tbody>${rows}</tbody><script>\\"updatedAt\\",\\"2026-12-04T07:01:34.867Z\\",\\"tradingDay\\",\\"2026-12-04\\"</script>`
    const data = projectSource('china_sectors_aimeto', html) as { tradingDay: string; taxonomy: string; leaders: unknown[]; laggards: unknown[] }
    expect(data).toMatchObject({ tradingDay: '2026-12-04', taxonomy: 'Tencent industry board' })
    expect(data.leaders[0]).toMatchObject({ name: '行业0', changePercent: 5 })
    expect(data.laggards[0]).toMatchObject({ name: '行业9', changePercent: -4 })
    const table = ['tradingDay', '2026-12-08', 'updatedAt', '2026-12-08T05:46:39.061Z', { _0: 1, _2: 3 }]
    const shared = `<tbody>${rows}</tbody><script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(JSON.stringify(table))})</script>`
    expect(projectSource('china_sectors_aimeto', shared)).toMatchObject({ tradingDay: '2026-12-08', updatedAt: '2026-12-08T05:46:39.061Z' })
    const invalid = [...table.slice(0, 4), { _0: 999, _2: 3 }]
    expect(() => projectSource('china_sectors_aimeto', shared.replace(JSON.stringify(JSON.stringify(table)), JSON.stringify(JSON.stringify(invalid))))).toThrow(/trading date/)
    expect(() => projectSource('china_sectors_aimeto', html.replace('2026-12-04T07:01:34.867Z', '2026-12-03T07:01:34.867Z'))).toThrow(/date mismatch/)
    expect(() => projectSource('china_sectors_aimeto', html.replace(rows, rows.slice(0, rows.indexOf('</tr>') + 5)))).toThrow(/sector rows/)
  })
  it('extracts ten distinct daily Trending rows and rejects partial pages', () => {
    const article = (index: number) => `<article class="Box-row"><h2 class="h3 lh-condensed"><a href="/owner/repo-${index}">repo</a></h2><p class="col-9 color-fg-muted">Project ${index}</p><span>${index} stars today</span></article>`
    const html = Array.from({ length: 10 }, (_, index) => article(index + 1)).join('')
    expect(projectSource('github_trending_daily', html)).toMatchObject({ period: 'daily', ranking: [
      { rank: 1, repository: 'owner/repo-1', starsToday: 1 },
      ...Array.from({ length: 8 }, (_, index) => ({ rank: index + 2 })),
      { rank: 10, repository: 'owner/repo-10', starsToday: 10 },
    ] })
    expect(() => projectSource('github_trending_daily', html.replace(article(10), ''))).toThrow(/ten distinct/)
  })
  it('projects bounded LoomLab public repository growth signals', () => {
    const rows = [{ full_name: 'loomlab-ai/tool', html_url: 'https://github.com/loomlab-ai/tool',
      description: 'Agent tool', stargazers_count: 12, forks_count: 3, open_issues_count: 2,
      updated_at: '2026-12-01T00:00:00Z', pushed_at: '2026-12-01T00:00:00Z', archived: false,
      topics: ['agents'] }, { full_name: 'other/private', stargazers_count: 999 }]
    expect(projectSource('loomlab_repos', JSON.stringify(rows))).toMatchObject({ repositories: [{ name: 'loomlab-ai/tool',
      url: 'https://github.com/loomlab-ai/tool', description: 'Agent tool', stars: 12, forks: 3,
      openIssues: 2, updatedAt: '2026-12-01T00:00:00Z', pushedAt: '2026-12-01T00:00:00Z',
      archived: false, topics: ['agents'] }], metricScope: expect.stringContaining('do not measure traffic') })
  })
  it('keeps the first reading section separate from later arguments', () => {
    const report = '<h2>农民问题的严重性</h2><p>五县调查和三种态度。</p><h2>组织起来</h2><p>农会人数。</p><h2>“糟得很”和“好得很”</h2><p>孙中山四十年。</p>'
    const projected = projectSource('mao_text', report) as { firstSection: string; laterSectionHeading: string }
    expect(projected.firstSection).toContain('五县调查')
    expect(projected.firstSection).not.toContain('孙中山')
    expect(projected.laterSectionHeading).toContain('糟得很')
    expect(projectSource('mao_museum', '<p>1927年1月4日至2月5日考察五县，3月刊登，4月出版。</p>'))
      .toMatchObject({ collectionNote: expect.stringContaining('3月刊登') })
  })
  it('rejects credentials, local URLs, unexpected ports and hosts', () => {
    for (const url of ['http://query1.finance.yahoo.com/a', 'https://localhost/a', 'https://127.0.0.1/a', 'https://api.github.com:444/a', 'https://owner:secret@api.github.com/a', 'https://evil.example/a']) {
      expect(() => validateUrl(url)).toThrow()
    }
    expect(validateUrl('https://push2delay.eastmoney.com/api/qt/clist/get').hostname).toBe('push2delay.eastmoney.com')
  })
  it('uses the latest two actual closes rather than a multi-day baseline', () => {
    const body = JSON.stringify({ chart: { result: [{ meta: { chartPreviousClose: 50, symbol: '^GSPC' }, timestamp: [1, 2, 3], indicators: { quote: [{ close: [100, null, 110] }] } }] } })
    expect(projectSource('sp500', body)).toMatchObject({ changePercent: expect.closeTo(10, 8), observations: [{ at: '1970-01-01T00:00:01.000Z', close: 100 }, { at: '1970-01-01T00:00:03.000Z', close: 110 }] })
  })
  it('rejects a malformed latest daily bar instead of computing a market move from older data', () => {
    const chart = (close: unknown[], timestamp: unknown[]) => JSON.stringify({ chart: { result: [{ meta: { symbol: '^GSPC' }, timestamp, indicators: { quote: [{ close }] } }] } })
    expect(() => projectSource('sp500', chart([100, -5], [1, 2]))).toThrow(/invalid close/i)
    expect(() => projectSource('sp500', chart([100, 110], [1, 'bad']))).toThrow(/invalid timestamp/i)
  })
  it('shows the market source failure reason to the Agent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-invalid-bars-'))
    try {
      const body = JSON.stringify({ chart: { result: [{ meta: { symbol: '^GSPC' }, timestamp: [1, 2], indicators: { quote: [{ close: [100, -5] }] } }] } })
      const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
      expect(await fetchSources(['sp500'], dir, transport)).toMatchObject([{
        available: false, reason: 'Yahoo daily bars contain an invalid close',
      }])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('uses dated Tencent CSI 300 bars when Yahoo exposes only one close', () => {
    expect(sources.csi300.url).toContain('web.ifzq.gtimg.cn')
    const body = JSON.stringify({ code: 0, data: { sh000300: { day: [
      ['2026-12-01', '4075.400', '4082.270', '4096.170', '4066.610', '210477345'],
      ['2026-12-02', '4080.880', '4076.090', '4093.550', '4053.870', '183203426'],
    ] } } })
    expect(projectSource('csi300', body)).toMatchObject({
      previous: { date: '2026-12-01', close: 4082.27 },
      latest: { date: '2026-12-02', close: 4076.09 },
      changePercent: expect.closeTo((4076.09 / 4082.27 - 1) * 100, 8),
    })
    const invalidLatest = JSON.stringify({ code: 0, data: { sh000300: { day: [
      ['2026-11-30', '100', '100'], ['2026-12-01', '100', '102'], ['2026-12-02', '102', 'bad'],
    ] } } })
    expect(() => projectSource('csi300', invalidLatest)).toThrow(/invalid close/)
  })
  it('reports an upstream sector failure instead of presenting it as an empty market', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ rc: 102, data: null })))
      expect(await fetchSources(['china_sectors'], dir, transport)).toMatchObject([{
        available: false,
        reason: 'Eastmoney sector response rc=102; data is unavailable',
      }])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('excludes future Tencent bars from an as-of replay while preserving the original response', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-asof-bars-'))
    try {
      const body = JSON.stringify({ code: 0, data: { sh000300: { day: [
        ['2026-12-03', '100', '100'], ['2026-12-04', '100', '102'], ['2026-12-07', '102', '999'],
      ] } } })
      const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(body))
      expect(await fetchSources(['csi300'], dir, transport, '2026-12-04T07:25:00Z')).toMatchObject([{
        available: true, data: { latest: { date: '2026-12-04', close: 102 }, previous: { date: '2026-12-03', close: 100 }, changePercent: expect.closeTo(2, 8) },
      }])
      const originals = await readdir(dir)
      expect(JSON.parse(await readFile(path.join(dir, originals[0]!), 'utf8')).body).toBe(body)
      expect(await fetchSources(['csi300'], dir, transport, '2026-12-03T07:25:00Z')).toMatchObject([{
        available: false, reason: expect.stringContaining('fewer than two'),
      }])
    } finally { await rm(dir, { recursive: true, force: true }) }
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
  it('keeps useful failure categories without leaking arbitrary transport messages', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const network = Object.assign(new Error('private proxy URL and credential'), { cause: { code: 'ECONNRESET' } })
      const transport = vi.fn<typeof fetch>().mockRejectedValue(network)
      expect(await fetchSources(['china_sectors'], dir, transport)).toMatchObject([{ available: false, reason: 'Network transport ECONNRESET' }])
      transport.mockResolvedValue(new Response('x'.repeat(2_000_001)))
      expect(await fetchSources(['ai_blog'], dir, transport)).toMatchObject([{ available: false, reason: 'Source exceeds 2 MB' }])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('retries a transient Trending network failure and keeps the successful snapshot', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-sources-'))
    try {
      const article = (index: number) => `<article class="Box-row"><h2 class="h3"><a href="/owner/repo-${index}">repo</a></h2><p class="col-9">Item ${index}</p><span>${index} stars today</span></article>`
      const html = Array.from({ length: 10 }, (_, index) => article(index + 1)).join('')
      const network = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })
      const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(network).mockResolvedValue(new Response(html))
      const result = await fetchSources(['github_trending_daily'], dir, transport)
      expect(transport).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject([{ available: true, data: { ranking: [
        { rank: 1, repository: 'owner/repo-1', starsToday: 1 },
        ...Array.from({ length: 9 }, (_, index) => ({ rank: index + 2 })),
      ] } }])
      expect(await readdir(dir)).toHaveLength(1)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('retries a transient market source failure once and preserves a permanent failure', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'personal-market-retry-'))
    try {
      const network = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })
      const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(network)
        .mockResolvedValueOnce(new Response(JSON.stringify({ rc: 0, data: { diff: [{ f12: 'BK1' }] } })))
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
      expect(await fetchSources(['china_sectors'], dir, transport)).toMatchObject([{ available: true }])
      expect(transport).toHaveBeenCalledTimes(2)
      expect(await fetchSources(['sse_calendar'], dir, transport)).toMatchObject([{ available: false, reason: 'HTTP 403' }])
      expect(transport).toHaveBeenCalledTimes(3)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

it('preserves calendar year columns and the year attached to early-close notes', () => {
  const html = '<table><tr><th>Holiday</th><th>2026</th><th>2027</th><th>2028</th></tr><tr><td>Independence Day</td><td>Friday, July 3 (observed)</td><td>Monday, July 5</td><td>Tuesday, July 4</td></tr></table><p>Each market will close early on Monday, July 3, 2028.</p>'
  expect(projectSource('nyse_calendar', html)).toMatchObject({ tables: [[['Holiday', '2026', '2027', '2028'], ['Independence Day', 'Friday, July 3 (observed)', 'Monday, July 5', 'Tuesday, July 4']]], earlyCloseNotes: ['Each market will close early on Monday, July 3, 2028.'] })
})
