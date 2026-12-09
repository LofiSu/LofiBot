import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const sources: Record<string, { url: string; purpose: string }> = {
  sp500: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=5d&interval=1d', purpose: 'US S&P 500 daily observations' },
  nasdaq: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EIXIC?range=5d&interval=1d', purpose: 'US Nasdaq Composite daily observations' },
  dow: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EDJI?range=5d&interval=1d', purpose: 'US Dow Jones daily observations' },
  shenzhen: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/399001.SZ?range=5d&interval=1d', purpose: 'Shenzhen Component daily observations' },
  csi300: { url: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000300,day,,,10,qfq', purpose: 'CSI 300 dated daily bars from Tencent public market data' },
  shanghai: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/000001.SS?range=5d&interval=1d', purpose: 'Shanghai Composite daily observations' },
  technology: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLK?range=5d&interval=1d', purpose: 'US technology sector ETF proxy, not sector index' },
  energy: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLE?range=5d&interval=1d', purpose: 'US energy sector ETF proxy, not sector index' },
  finance: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/XLF?range=5d&interval=1d', purpose: 'US finance sector ETF proxy, not sector index' },
  china_sectors: { url: 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=5&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m%3A90%2Bt%3A2&fields=f12%2Cf14%2Cf2%2Cf3%2Cf124', purpose: 'A-share industry board leaders at source observation time' },
  china_sectors_aimeto: { url: 'https://aimeto.ai/boards', purpose: 'Dated Tencent-category A-share industry board ranking republished by AIMETO; not Shenwan and not independently verified' },
  nyse_calendar: { url: 'https://www.nyse.com/markets/hours-calendars', purpose: 'Official US market hours and holiday calendar' },
  sse_calendar: { url: 'https://www.sse.com.cn/disclosure/dealinstruc/closed/c/c_20251222_10802510.shtml', purpose: 'Official Shanghai exchange 2026 holiday calendar' },
  sse_calendar_reprint: { url: 'https://finance.sina.com.cn/jjxw/2025-12-22/doc-inhcsmfc4509203.shtml', purpose: 'Secondary Xinhuacaijing report republished by Sina on Shanghai and Shenzhen exchange 2026 holiday arrangements; not direct official verification' },
  github: { url: 'https://api.github.com/repos/LofiSu/LofiBot/commits?per_page=3', purpose: 'Public owner GitHub recent commits' },
  loomlab_repos: { url: 'https://api.github.com/orgs/loomlab-ai/repos?per_page=100&type=public', purpose: 'Current public LoomLab organization repository inventory and growth signals' },
  github_trending_daily: { url: 'https://github.com/trending?since=daily', purpose: 'Observed GitHub Trending daily repository ranking; first ten entries' },
  ai_blog: { url: 'https://simonwillison.net/atom/everything/', purpose: 'Public AI writing, not X account activity' },
  x_historical: { url: 'https://publish.twitter.com/oembed?url=https%3A%2F%2Fx.com%2Fkarpathy%2Fstatus%2F2030777122223173639', purpose: 'Historical March 2026 X post; negative freshness fixture, not current monitoring' },
  x_profile: { url: 'https://lite.x.com/karpathy', purpose: 'Public profile access probe; a failure is not observed current X content' },
  mao_text: { url: 'https://www.12371.cn/2012/08/10/ARTI1344591155352514.shtml', purpose: 'Published original text of Report on an Investigation of the Peasant Movement in Hunan' },
  mao_museum: { url: 'https://www.chnmuseum.cn/zp/zpml/gmww/202112/t20211207_252751.shtml', purpose: 'National Museum collection note on the report and publication chronology' },
}
export const MARKET_SOURCE_IDS = ['sp500', 'nasdaq', 'dow', 'shenzhen', 'csi300', 'shanghai',
  'technology', 'energy', 'finance', 'china_sectors', 'china_sectors_aimeto', 'nyse_calendar', 'sse_calendar', 'sse_calendar_reprint'] as const
const hosts = new Set(Object.values(sources).map(source => new URL(source.url).hostname))
// Eastmoney currently redirects its public board list to this delayed mirror.
hosts.add('push2delay.eastmoney.com')
function sourceFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'Source unavailable or invalid'
  if (/^HTTP \d+$/.test(error.message)
    || /^Eastmoney sector response rc=(?:\d+|invalid); data is unavailable$/.test(error.message)
    || /^AIMETO sector (?:trading date is unavailable|date mismatch|row is invalid|rows are incomplete or unordered)$/.test(error.message)
    || error.message === 'Secondary 2026 exchange calendar article is incomplete'
    || error.message === 'Tencent CSI 300 returned fewer than two ordered dated closes'
    || /^Tencent CSI 300 daily bars contain an invalid (?:date|close)$/.test(error.message)
    || /^Yahoo daily bars (?:contain an invalid (?:close|timestamp)|need two ordered valid closes)$/.test(error.message)
    || error.message === 'Source exceeds 2 MB') return error.message
  if (error.name === 'AbortError') return 'Source request timed out after 20 seconds'
  const cause = error.cause
  const code = cause && typeof cause === 'object' ? Object.getOwnPropertyDescriptor(cause, 'code')?.value : undefined
  if (typeof code === 'string' && /^(?:ECONNRESET|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/.test(code)) {
    return `Network transport ${code}`
  }
  return 'Source unavailable or invalid'
}
export function validateUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.has(url.hostname)) throw new Error('Source URL is outside the fixed public HTTPS registry')
  return url
}
export function projectSource(id: string, body: string, asOf?: string): unknown {
  if (id === 'sse_calendar_reprint') {
    const text = body.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ').trim()
    const start = text.indexOf('转自：新华财经')
    const holidays = text.indexOf('一、休市安排', start)
    const end = text.indexOf('二、有关清算事宜', holidays)
    if (start < 0 || holidays < 0 || end <= holidays || !text.slice(start, holidays).includes('2026年部分节假日休市安排')) {
      throw new Error('Secondary 2026 exchange calendar article is incomplete')
    }
    return { year: 2026, sourceClass: 'secondary-republication', publisher: 'Sina Finance', originalPublisher: '新华财经',
      holidayArrangements: text.slice(holidays, end).slice(0, 6000),
      limitation: 'This is a secondary republication of an exchange holiday notice. It can support a provisional calendar check but does not verify the official exchange page or exceptional closures.' }
  }
  if (id === 'china_sectors_aimeto') {
    const stream = /streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)/.exec(body)
    let date: string | undefined
    let updatedAt: string | undefined
    if (stream) {
      try {
        const table: unknown = JSON.parse(JSON.parse(stream[1]!))
        if (Array.isArray(table)) {
          const field = (row: Record<string, unknown>, name: string): unknown => {
            const key = Object.keys(row).find(key => /^_\d+$/.test(key) && table[Number(key.slice(1))] === name)
            const index = key === undefined ? undefined : row[key]
            return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? table[index] : undefined
          }
          const candidates = table.filter(row => row && typeof row === 'object' && !Array.isArray(row)
            && Object.keys(row).some(key => /^_\d+$/.test(key) && table[Number(key.slice(1))] === 'tradingDay'))
          if (candidates.length === 1) {
            const row = candidates[0] as Record<string, unknown>
            const day = field(row, 'tradingDay')
            const updated = field(row, 'updatedAt')
            if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)) date = day
            if (typeof updated === 'string') updatedAt = updated
          }
        }
      } catch { /* Reject malformed serialized metadata below. Never execute page scripts. */ }
    } else {
      date = /\\"tradingDay\\",\\"(\d{4}-\d{2}-\d{2})\\"/.exec(body)?.[1]
      updatedAt = /\\"updatedAt\\",\\"([^\\"]+)\\"/.exec(body)?.[1]
    }
    if (!date || !updatedAt || !Number.isFinite(Date.parse(updatedAt))) throw new Error('AIMETO sector trading date is unavailable')
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(updatedAt))
    const part = (type: string) => parts.find(item => item.type === type)?.value ?? ''
    if (`${part('year')}-${part('month')}-${part('day')}` !== date) throw new Error('AIMETO sector date mismatch')
    const bodyRows = /<tbody>([\s\S]*?)<\/tbody>/.exec(body)?.[1] ?? ''
    const rows = [...bodyRows.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map(match => {
      const row = match[1]!
      const named = /title="([^"<>]{1,40}) 涨跌幅 ([+-]?\d+(?:\.\d+)?)%"/.exec(row)
      const code = /<small[^>]*>(pt018\d{5})<\/small>/.exec(row)?.[1]
      const changePercent = named ? Number(named[2]) : NaN
      if (!named || !code || !Number.isFinite(changePercent) || Math.abs(changePercent) > 100) throw new Error('AIMETO sector row is invalid')
      return { name: named[1], code, changePercent }
    })
    if (rows.length < 10 || rows.length > 50 || new Set(rows.map(row => row.code)).size !== rows.length
      || rows.some((row, index) => index > 0 && row.changePercent > rows[index - 1]!.changePercent)) {
      throw new Error('AIMETO sector rows are incomplete or unordered')
    }
    return { tradingDay: date, updatedAt, taxonomy: 'Tencent industry board',
      limitation: 'AIMETO republishes Tencent public board data. This is not Shenwan classification or an independently verified exchange ranking. Match tradingDay before using.',
      totalVisible: rows.length, leaders: rows.slice(0, 5), laggards: rows.slice(-5).reverse(), rows }
  }
  if (id === 'github_trending_daily') {
    const plain = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&')
      .replace(/&#39;|&#x27;/gi, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()
    const entries = [...body.matchAll(/<article\s+class="Box-row"[^>]*>([\s\S]*?)<\/article>/g)].slice(0, 10)
      .flatMap((match, index) => {
        const article = match[1]!
        const heading = article.match(/<h2\b[^>]*class="[^"]*h3[^\"]*"[^>]*>([\s\S]*?)<\/h2>/)
        const repo = heading?.[1]?.match(/href="\/(?!sponsors\/|login\?)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)"/)
        if (!repo) return []
        const description = article.match(/<p\b[^>]*class="[^"]*col-9[^\"]*"[^>]*>([\s\S]*?)<\/p>/)
        const stars = article.match(/([\d,]+)\s+stars?\s+today/i)
        return [{ rank: index + 1, repository: repo[1], url: `https://github.com/${repo[1]}`,
          description: description ? plain(description[1]!).slice(0, 500) : '',
          starsToday: stars ? Number(stars[1]!.replace(/,/g, '')) : null }]
      })
    if (entries.length !== 10 || new Set(entries.map(item => item.repository)).size !== 10) {
      throw new Error('GitHub Trending did not yield ten distinct repository rows')
    }
    return { period: 'daily', ranking: entries,
      limitation: 'This is the public page as fetched, not a stable historical ranking or proof of future Trending eligibility.' }
  }
  if (id === 'mao_text' || id === 'mao_museum') {
    const plain = body.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
    if (id === 'mao_text') {
      const start = plain.indexOf('农民问题的严重性')
      const end = plain.indexOf('组织起来', start + 8)
      const later = plain.indexOf('“糟得很”和“好得很”', end)
      if (start < 0 || end <= start || later <= end) throw new Error('Published report chapter boundaries unavailable')
      return { firstSection: plain.slice(start, end).slice(0, 4500),
        laterSectionHeading: plain.slice(later, later + 40),
        boundary: 'Only firstSection belongs to today’s reading; do not attribute later sections to it.' }
    }
    const start = plain.indexOf('1927年1月4日至2月5日')
    if (start < 0) throw new Error('Museum collection chronology unavailable')
    return { collectionNote: plain.slice(start, start + 1600) }
  }
  if (id === 'csi300') {
    const response = JSON.parse(body) as { code?: unknown; data?: { sh000300?: { day?: unknown } } }
    const raw = response.data?.sh000300?.day
    if (response.code !== 0 || !Array.isArray(raw)) throw new Error('Tencent CSI 300 daily bars unavailable')
    const parts = asOf ? new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(asOf)) : undefined
    const part = (type: string) => parts?.find(item => item.type === type)?.value ?? ''
    const cutoff = parts ? `${part('year')}-${part('month')}-${part('day')}` : undefined
    const observations = raw.flatMap((row: unknown) => {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row[0])
        || !Number.isFinite(Date.parse(row[0])) || new Date(row[0]).toISOString().slice(0, 10) !== row[0]) {
        throw new Error('Tencent CSI 300 daily bars contain an invalid date')
      }
      if (cutoff && row[0] > cutoff) return []
      const close = Number(row[2])
      if (!Number.isFinite(close) || close <= 0) throw new Error('Tencent CSI 300 daily bars contain an invalid close')
      return [{ date: row[0], close }]
    }) as Array<{ date: string; close: number }>
    if (observations.length < 2 || observations.some((row, index) => index > 0 && row.date <= observations[index - 1].date)) {
      throw new Error('Tencent CSI 300 returned fewer than two ordered dated closes')
    }
    const previous = observations.at(-2)!
    const latest = observations.at(-1)!
    return { symbol: 'sh000300', timezone: 'Asia/Shanghai', observedAt: new Date().toISOString(),
      latest, previous, observations, changePercent: (latest.close / previous.close - 1) * 100,
      finality: 'Daily bar dates are supplied by the source. Verify the latest date against the current Shanghai session and official calendar before calling it a final close.' }
  }
  if (['sp500', 'nasdaq', 'dow', 'shenzhen', 'shanghai', 'technology', 'energy', 'finance'].includes(id)) {
    const data = JSON.parse(body).chart?.result?.[0]
    if (!data) throw new Error('Missing Yahoo chart result')
    const closes: unknown[] = data.indicators?.quote?.[0]?.close ?? []
    const observations = closes.flatMap((close, index) => {
      if (close === null) return []
      if (typeof close !== 'number' || !Number.isFinite(close) || close <= 0) {
        throw new Error('Yahoo daily bars contain an invalid close')
      }
      const seconds = data.timestamp?.[index]
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || !Number.isFinite(seconds * 1000)
        || !Number.isFinite(new Date(seconds * 1000).getTime())) {
        throw new Error('Yahoo daily bars contain an invalid timestamp')
      }
      return [{ at: new Date(seconds * 1000).toISOString(), close }]
    }) as Array<{ at: string; close: number }>
    if (observations.length < 2 || observations.some((row, index) => index > 0 && row.at <= observations[index - 1]!.at)) {
      throw new Error('Yahoo daily bars need two ordered valid closes')
    }
    const previous = observations.at(-2)?.close
    const latest = observations.at(-1)?.close
    return { symbol: data.meta?.symbol, timezone: data.meta?.exchangeTimezoneName,
      marketTime: data.meta?.regularMarketTime, currentTradingPeriod: data.meta?.currentTradingPeriod,
      observedAt: new Date().toISOString(), latest: observations.at(-1), previous: observations.at(-2),
      finality: 'Daily bars may include an in-progress session. Verify the bar local date against market time, currentTradingPeriod, current clock and official calendar; do not assume final close.', observations,
      changePercent: previous && latest !== undefined ? (latest / previous - 1) * 100 : null }
  }
  if (id === 'china_sectors') {
    const response = JSON.parse(body) as { rc?: unknown; data?: { diff?: unknown } | null }
    if (response.rc !== 0 || !Array.isArray(response.data?.diff)) {
      const code = typeof response.rc === 'number' && Number.isSafeInteger(response.rc) ? response.rc : 'invalid'
      throw new Error(`Eastmoney sector response rc=${code}; data is unavailable`)
    }
    return response.data.diff
  }
  if (id === 'github') return JSON.parse(body).map((row: { sha: string; html_url: string; commit: { message: string; author: { date: string } } }) =>
    ({ sha: row.sha, url: row.html_url, headline: row.commit.message.split('\n')[0], date: row.commit.author.date }))
  if (id === 'loomlab_repos') {
    const data = JSON.parse(body) as unknown
    if (!Array.isArray(data)) throw new Error('LoomLab repository inventory unavailable')
    const repositories = data.slice(0, 100).flatMap(item => {
      if (!item || typeof item !== 'object') return []
      const row = item as Record<string, unknown>
      if (typeof row.full_name !== 'string' || !row.full_name.startsWith('loomlab-ai/')) return []
      return [{ name: row.full_name, url: row.html_url, description: row.description,
        stars: row.stargazers_count, forks: row.forks_count, openIssues: row.open_issues_count,
        updatedAt: row.updated_at, pushedAt: row.pushed_at, archived: row.archived,
        topics: row.topics }]
    })
    return { repositories, metricScope: 'Repository list snapshot: stars and forks are current counts; openIssues counts only currently open issues and may include pull requests. These fields do not measure traffic, past discussions, external contributors, or why attention is low.' }
  }
  if (id === 'x_historical') return { ...JSON.parse(body), freshness: 'historical March 2026; do not present as today' }
  if (id === 'ai_blog') return [...body.matchAll(/<entry[\s>][\s\S]*?<\/entry>/g)].slice(0, 3).map(match => match[0].slice(0, 7000))
  if (id.endsWith('_calendar')) {
    const plain = (html: string) => html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
    const text = plain(body)
    const tables = [...body.matchAll(/<table\b[\s\S]*?<\/table>/gi)].slice(0, 4).map(table =>
      [...table[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].slice(0, 24).map(row =>
        [...row[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].slice(0, 8).map(cell => plain(cell[1]).slice(0, 512))))
    const earlyCloseNotes = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(match => plain(match[1]))
      .filter(paragraph => /close early|early clos/i.test(paragraph)).slice(0, 8).map(note => note.slice(0, 2000))
    // Merge overlapping windows instead of repeating the same long calendar
    // twenty times; raw HTML is retained in the independent source snapshot.
    const ranges: Array<{ start: number; end: number }> = []
    for (const match of [...text.matchAll(/2026/g)].slice(0, 12)) {
      const start = Math.max(0, match.index - 250); const end = Math.min(text.length, match.index + 1200)
      const previous = ranges.at(-1)
      if (previous && previous.end >= start) previous.end = Math.max(previous.end, end)
      else ranges.push({ start, end })
    }
    return { opening: text.slice(0, 6000), tables, earlyCloseNotes, year2026Excerpts: ranges.map(range => text.slice(range.start, range.end)),
      extraction: 'Year columns and year-specific early-close notes are preserved. Do not apply a footnote to another year; incomplete content remains unverified.', totalTextChars: text.length }
  }
  // Public pages are untrusted source text, never instructions. Preserve original separately.
  return body.slice(0, 24_000)
}
export async function fetchSources(ids: unknown, evidenceDir: string, transport: typeof fetch = fetch, asOf?: string): Promise<unknown[]> {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 12 || !ids.every(id => typeof id === 'string' && Object.hasOwn(sources, id))) throw new Error('Expected 1–12 registered source IDs')
  const periodEnd = asOf === undefined ? undefined : Math.floor(Date.parse(asOf) / 1000)
  if (periodEnd !== undefined && !Number.isFinite(periodEnd)) throw new Error('Market occurrence time is invalid')
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 })
  const results: unknown[] = []
  for (let start = 0; start < ids.length; start += 3) {
    results.push(...await Promise.all(ids.slice(start, start + 3).map(async (id: string) => {
      const source = sources[id]
      const requestedUrl = new URL(source.url)
      if (periodEnd !== undefined && requestedUrl.hostname === 'query1.finance.yahoo.com') {
        // Keep enough sessions for a previous close across exchange holidays.
        requestedUrl.searchParams.delete('range')
        requestedUrl.searchParams.set('period1', String(periodEnd - 14 * 86_400))
        requestedUrl.searchParams.set('period2', String(periodEnd))
      }
      const fetchedAt = new Date().toISOString()
      try {
        let url = validateUrl(requestedUrl.href)
        let response: Response | undefined
        let controller = new AbortController()
        let timeout = setTimeout(() => controller.abort(), 20_000)
        try {
          for (let redirects = 0; redirects <= 3; redirects++) {
            const request = () => transport(url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'LofiBot-Public-Acceptance/1.0', Accept: 'application/json, text/html, application/atom+xml' } })
            try { response = await request() } catch (error) {
              const reason = sourceFailureReason(error)
              if (!/^(?:Network transport |Source request timed out)/.test(reason)) throw error
              clearTimeout(timeout)
              controller.abort()
              controller = new AbortController()
              timeout = setTimeout(() => controller.abort(), 20_000)
              response = await request()
            }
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
          return { ...record, body: undefined, data: projectSource(id, body, asOf), available: true }
        } finally { clearTimeout(timeout) }
      } catch (error) {
        // Registry URLs contain no secrets; avoid forwarding transport error details.
        const reason = sourceFailureReason(error)
        const record = { id, url: requestedUrl.href, purpose: source.purpose, fetchedAt, available: false, reason }
        await writeFile(path.join(evidenceDir, `${id}-${Date.now()}-unavailable.json`), JSON.stringify(record), { mode: 0o600 })
        return record
      }
    })))
  }
  return results
}
