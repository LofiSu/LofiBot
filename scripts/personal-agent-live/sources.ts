import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const sources: Record<string, { url: string; purpose: string }> = {
  sp500: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=5d&interval=1d', purpose: 'US S&P 500 daily observations' },
  nasdaq: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EIXIC?range=5d&interval=1d', purpose: 'US Nasdaq Composite daily observations' },
  dow: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EDJI?range=5d&interval=1d', purpose: 'US Dow Jones daily observations' },
  shenzhen: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/399001.SZ?range=5d&interval=1d', purpose: 'Shenzhen Component daily observations' },
  csi300: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/000300.SS?range=5d&interval=1d', purpose: 'CSI 300 daily observations' },
  shanghai: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/000001.SS?range=5d&interval=1d', purpose: 'Shanghai Composite daily observations' },
  technology: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLK?range=5d&interval=1d', purpose: 'US technology sector ETF proxy, not sector index' },
  energy: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLE?range=5d&interval=1d', purpose: 'US energy sector ETF proxy, not sector index' },
  finance: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLF?range=5d&interval=1d', purpose: 'US finance sector ETF proxy, not sector index' },
  china_sectors: { url: 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=5&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m%3A90%2Bt%3A2&fields=f12%2Cf14%2Cf2%2Cf3%2Cf124', purpose: 'A-share industry board leaders at source observation time' },
  nyse_calendar: { url: 'https://www.nyse.com/markets/hours-calendars', purpose: 'Official US market hours and holiday calendar' },
  sse_calendar: { url: 'https://www.sse.com.cn/disclosure/dealinstruc/closed/c/c_20251222_10802510.shtml', purpose: 'Official Shanghai exchange 2026 holiday calendar' },
  github: { url: 'https://api.github.com/repos/LofiSu/LofiBot/commits?per_page=3', purpose: 'Public owner GitHub recent commits' },
  ai_blog: { url: 'https://simonwillison.net/atom/everything/', purpose: 'Public AI writing, not X account activity' },
  x_historical: { url: 'https://publish.twitter.com/oembed?url=https%3A%2F%2Fx.com%2Fkarpathy%2Fstatus%2F2030777122223173639', purpose: 'Historical March 2026 X post; negative freshness fixture, not current monitoring' },
  x_profile: { url: 'https://lite.x.com/karpathy', purpose: 'Public profile access probe; a failure is not observed current X content' },
}
const hosts = new Set(Object.values(sources).map(source => new URL(source.url).hostname))
export function validateUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.has(url.hostname)) throw new Error('Source URL is outside the fixed public HTTPS registry')
  return url
}
export function projectSource(id: string, body: string): unknown {
  if (['sp500', 'nasdaq', 'dow', 'shenzhen', 'csi300', 'shanghai', 'technology', 'energy', 'finance'].includes(id)) {
    const data = JSON.parse(body).chart?.result?.[0]
    if (!data) throw new Error('Missing Yahoo chart result')
    const closes: (number | null)[] = data.indicators?.quote?.[0]?.close ?? []
    const observations = closes.flatMap((close, index) => typeof close === 'number'
      ? [{ at: new Date(data.timestamp[index] * 1000).toISOString(), close }] : [])
    const previous = observations.at(-2)?.close
    const latest = observations.at(-1)?.close
    return { symbol: data.meta?.symbol, timezone: data.meta?.exchangeTimezoneName,
      marketTime: data.meta?.regularMarketTime, currentTradingPeriod: data.meta?.currentTradingPeriod,
      observedAt: new Date().toISOString(), latest: observations.at(-1), previous: observations.at(-2),
      finality: 'Daily bars may include an in-progress session. Verify the bar local date against market time, currentTradingPeriod, current clock and official calendar; do not assume final close.', observations,
      changePercent: previous && latest !== undefined ? (latest / previous - 1) * 100 : null }
  }
  if (id === 'china_sectors') return JSON.parse(body).data?.diff ?? []
  if (id === 'github') return JSON.parse(body).map((row: { sha: string; html_url: string; commit: { message: string; author: { date: string } } }) =>
    ({ sha: row.sha, url: row.html_url, headline: row.commit.message.split('\n')[0], date: row.commit.author.date }))
  if (id === 'x_historical') return { ...JSON.parse(body), freshness: 'historical March 2026; do not present as today' }
  if (id === 'ai_blog') return [...body.matchAll(/<entry[\s>][\s\S]*?<\/entry>/g)].slice(0, 3).map(match => match[0].slice(0, 7000))
  if (id.endsWith('_calendar')) {
    const text = body.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
    const excerpts = [...text.matchAll(/2026/g)].slice(0, 20).map(match => text.slice(Math.max(0, match.index - 1500), match.index + 4500))
    return { opening: text.slice(0, 6000), year2026Excerpts: excerpts, extraction: 'HTML tags removed; incomplete source content must be marked unverified', totalTextChars: text.length }
  }
  // Public pages are untrusted source text, never instructions. Preserve original separately.
  return body.slice(0, 24_000)
}
export async function fetchSources(ids: unknown, evidenceDir: string, transport: typeof fetch = fetch): Promise<unknown[]> {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 12 || !ids.every(id => typeof id === 'string' && Object.hasOwn(sources, id))) throw new Error('Expected 1–12 registered source IDs')
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 })
  const results: unknown[] = []
  for (let start = 0; start < ids.length; start += 3) {
    results.push(...await Promise.all(ids.slice(start, start + 3).map(async (id: string) => {
      const source = sources[id]
      const fetchedAt = new Date().toISOString()
      try {
        let url = validateUrl(source.url)
        let response: Response | undefined
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 20_000)
        try {
          for (let redirects = 0; redirects <= 3; redirects++) {
            response = await transport(url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'LofiBot-Public-Acceptance/1.0', Accept: 'application/json, text/html, application/atom+xml' } })
            if (![301, 302, 303, 307, 308].includes(response.status)) break
            await response.body?.cancel()
            url = validateUrl(new URL(response.headers.get('location') ?? '', url).href)
            if (redirects === 3) throw new Error('Too many redirects')
          }
          if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'missing'}`)
          const reader = response.body?.getReader()
          if (!reader) throw new Error('Empty response')
          const chunks: Uint8Array[] = []
          let bytes = 0
          while (true) {
            const next = await reader.read()
            if (next.done) break
            bytes += next.value.byteLength
            if (bytes > 2_000_000) { await reader.cancel(); throw new Error('Source exceeds 2 MB') }
            chunks.push(next.value)
          }
          const body = Buffer.concat(chunks).toString('utf8')
          const digest = createHash('sha256').update(body).digest('hex')
          const record = { id, url: url.href, fetchedAt, sha256: digest, purpose: source.purpose, body }
          await writeFile(path.join(evidenceDir, `${id}-${Date.now()}-${digest.slice(0, 12)}.json`), JSON.stringify(record, null, 2), { mode: 0o600 })
          return { ...record, body: undefined, data: projectSource(id, body), available: true }
        } finally { clearTimeout(timeout) }
      } catch (error) {
        // Registry URLs contain no secrets; avoid forwarding transport error details.
        const reason = error instanceof Error && /^HTTP \d+$/.test(error.message) ? error.message : 'Source unavailable or invalid'
        const record = { id, url: source.url, purpose: source.purpose, fetchedAt, available: false, reason }
        await writeFile(path.join(evidenceDir, `${id}-${Date.now()}-unavailable.json`), JSON.stringify(record), { mode: 0o600 })
        return record
      }
    })))
  }
  return results
}
