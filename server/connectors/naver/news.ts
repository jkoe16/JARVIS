import type { AppConnector } from '../types.js'
import { defineConnector, fetchJson, int, invalid, listSummary, NotConfiguredError, str } from '../rest.js'

/**
 * 네이버 뉴스 connector (Naver Search API, news). Read only: it searches news articles, nothing else.
 * Keys live in server env only, never in the browser:
 *   NAVER_CLIENT_ID + NAVER_CLIENT_SECRET          -> NAVER Developers (openapi.naver.com)
 *   NAVER_API_HUB_KEY_ID + NAVER_API_HUB_KEY       -> NAVER API HUB (Naver Cloud), used first when set
 * The two kinds of keys are not interchangeable (Developers keys don't work on API HUB).
 */
const DEVELOPERS_URL = 'https://openapi.naver.com/v1/search/news.json'
const HUB_URL = 'https://naverapihub.apigw.ntruss.com/search/v1/news'

type Env = Record<string, string | undefined>
type Item = { title?: string; originallink?: string; link?: string; description?: string; pubDate?: string }
type NewsResponse = { total?: number; items?: Item[] }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/** Naver wraps matches in <b> and escapes HTML: plain text for chat and voice. */
export function plainText(s: string | undefined): string {
  return (s ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      const k = e.toLowerCase()
      if (ENTITIES[k]) return ENTITIES[k]
      const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : k.startsWith('#') ? parseInt(k.slice(1), 10) : NaN
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m
    })
    .replace(/\s+/g, ' ')
    .trim()
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토']
/** "Sat, 12 Dec 2026 17:53:00 +0900" -> "12/12(토) 17:53" in Korean time; '' if unreadable. */
export function koreanTime(pubDate: string | undefined): string {
  const t = Date.parse(pubDate ?? '')
  if (!Number.isFinite(t)) return ''
  const k = new Date(t + 9 * 3600_000)
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${DAYS[k.getUTCDay()]}) ${k.toISOString().slice(11, 16)}`
}

/** Only http(s) links reach the chat. */
const safeLink = (u: string | undefined) => (u && /^https?:\/\/[^\s"<>]+$/i.test(u) ? u : '')

function keys(env: Env): { url: string; headers: Record<string, string> } | null {
  if (env.NAVER_API_HUB_KEY_ID && env.NAVER_API_HUB_KEY)
    return { url: HUB_URL, headers: { 'X-NCP-APIGW-API-KEY-ID': env.NAVER_API_HUB_KEY_ID, 'X-NCP-APIGW-API-KEY': env.NAVER_API_HUB_KEY } }
  if (env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET)
    return { url: DEVELOPERS_URL, headers: { 'X-Naver-Client-Id': env.NAVER_CLIENT_ID, 'X-Naver-Client-Secret': env.NAVER_CLIENT_SECRET } }
  return null
}

const NOT_CONFIGURED =
  '네이버 뉴스 API 키가 설정되지 않았습니다. 서버 환경변수 NAVER_CLIENT_ID, NAVER_CLIENT_SECRET(또는 NAVER_API_HUB_KEY_ID, NAVER_API_HUB_KEY)을 등록하세요 (docs/connectors-naver.md).'

export function naverNewsConnector(fetchFn: typeof fetch = fetch, env: Env = process.env): AppConnector {
  return defineConnector({
    id: 'naver-news',
    name: '네이버 뉴스',
    category: 'naver',
    platforms: ['web'],
    auth: 'api_key',
    keywords: ['네이버뉴스', '뉴스', '기사', '헤드라인'],
    description: '네이버 검색 API로 뉴스 기사를 찾습니다. 읽기 전용.',
    caps: 'search_news:r:뉴스 검색',
    args: {
      search_news: {
        query: '검색어 (예: 인공지능, 날씨)',
        max: '개수 (선택, 1~10, 기본 5)',
        sort: '정렬 (선택, latest 최신순 | relevance 정확도순, 기본 latest)',
      },
    },
    configured: () => (keys(env) ? null : NOT_CONFIGURED),
    handlers: {
      async search_news(ctx, args) {
        const query = str(args.query, 100)
        if (!query) return invalid('검색어가 필요합니다.')
        const k = keys(env)
        if (!k) throw new NotConfiguredError(NOT_CONFIGURED)
        const display = int(args.max, 5, 1, 10)
        const sort = str(args.sort, 20) === 'relevance' ? 'sim' : 'date'
        const url = `${k.url}?${new URLSearchParams({ query, display: String(display), start: '1', sort })}`
        const r = await fetchJson<NewsResponse>(fetchFn, url, { headers: k.headers, signal: ctx.signal })
        const items = (r.items ?? []).slice(0, display).map((x) => ({
          title: plainText(x.title) || '(제목 없음)',
          time: koreanTime(x.pubDate),
          link: safeLink(x.link) || safeLink(x.originallink),
          summary: plainText(x.description).slice(0, 200),
        }))
        // The link sits on its own line so voice can skip it.
        const summary = listSummary(`'${query}' 뉴스`, items, (x) => `${x.title}${x.time ? ` (${x.time})` : ''}${x.link ? `\n  ${x.link}` : ''}`)
        return { ok: true, summary, data: { total: r.total ?? items.length, items } }
      },
    },
  })
}
