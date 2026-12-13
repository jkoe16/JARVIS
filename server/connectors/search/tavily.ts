import type { AppConnector, ConnectorContext } from '../types.js'
import { koreanTime } from '../naver/news.js'
import { defineConnector, fetchJson, int, invalid, listSummary, NotConfiguredError, ApiError, str } from '../rest.js'

/**
 * Web search (Tavily Search API). Read only. Env (server only): TAVILY_API_KEY.
 * Free plan: 1,000 credits a month without a card. Always "basic" depth = 1 credit per search;
 * auto_parameters stays off because it may switch to the 2-credit depth.
 */
const API = 'https://api.tavily.com/search'
const NOT_CONFIGURED = '웹 검색 API 키가 설정되지 않았습니다. 서버 환경변수 TAVILY_API_KEY를 등록하세요.'
type Env = Record<string, string | undefined>
type SearchResponse = { answer?: string; results?: { title?: string; url?: string; content?: string; published_date?: string }[] }

/** Korean press in two short lists: with one long list Tavily often returns nothing. */
const PRESS = [
  ['yna.co.kr', 'newsis.com', 'kbs.co.kr', 'imbc.com', 'sbs.co.kr', 'jtbc.co.kr'],
  ['hani.co.kr', 'khan.co.kr', 'joongang.co.kr', 'donga.com', 'chosun.com', 'mk.co.kr'],
]
/** Searched when no topic is given (politics, incidents, economy): "today's news" itself only finds front pages. */
const TODAY = [
  { query: '대통령', include_domains: PRESS[0] },
  { query: '경찰', include_domains: PRESS.flat() },
  { query: '경제', include_domains: PRESS.flat() },
]

/** A single article has an id or a date in its address. Front pages and lists do not. */
function isArticle(link: string): boolean {
  if (!link) return false
  const u = new URL(link)
  if (u.hostname.startsWith('stock.')) return false // price pages
  if (u.pathname.split('/').some((p) => /^(list(\.\w+)?|en|english)$/i.test(p))) return false // lists and English editions
  return /\d{5,}|\/\d{4}\/\d{2}\/\d{2}\//.test(u.pathname + u.search)
}

type Found = { title: string; time: string; text: string; link: string }

/** Mixes the lists, keeps articles about the topic (all of them if none names it), titles that name it first, no repeats. */
function pickNews(lists: Found[][], query: string): Found[] {
  const mixed = Array.from({ length: 20 }, (_, i) => lists.map((l) => l[i])).flat().filter(Boolean)
  const articles = mixed.filter((x, i, all) => isArticle(x.link) && !/^\S{0,10} ?뉴스$/.test(x.title) && all.findIndex((y) => y.title === x.title && isArticle(y.link)) === i)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const names = (t: string) => words.some((w) => t.toLowerCase().includes(w))
  const inTitle = articles.filter((x) => names(x.title))
  const inText = articles.filter((x) => !names(x.title) && names(x.text))
  return inTitle.length + inText.length ? [...inTitle, ...inText] : articles
}

export function tavilyConnector(fetchFn: typeof fetch = fetch, env: Env = process.env): AppConnector {
  const key = () => (env.TAVILY_API_KEY ?? '').trim()
  async function search(ctx: ConnectorContext, query: string, max: number, options: Record<string, unknown>) {
    if (!key()) throw new NotConfiguredError(NOT_CONFIGURED)
    const r = await fetchJson<SearchResponse>(fetchFn, API, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, max_results: max, search_depth: 'basic', auto_parameters: false, ...options }),
      signal: ctx.signal,
    })
    const items = (r.results ?? []).map((x) => ({ title: x.title?.trim() || '(제목 없음)', time: koreanTime(x.published_date), text: x.content ?? '', link: /^https?:\/\/[^\s"<>]+$/i.test(x.url ?? '') ? x.url! : '' }))
    return { answer: r.answer?.trim(), items }
  }
  // The link sits on its own line so voice can skip it.
  const line = (x: { title: string; time: string; link: string }) => `${x.title}${x.time ? ` (${x.time})` : ''}${x.link ? `\n  ${x.link}` : ''}`
  return defineConnector({
    id: 'web-search',
    name: '웹 검색',
    category: 'custom',
    platforms: ['web'],
    auth: 'api_key',
    keywords: ['뉴스', '기사', '웹검색', '인터넷', '인터넷검색', 'tavily'],
    description: 'Tavily로 인터넷을 검색해 짧은 답과 출처 링크를 보여 줍니다. 무료 한도는 월 1,000회입니다. 읽기 전용.',
    caps: 'search_web:r:웹 검색 search_news:r:뉴스 검색',
    args: {
      search_web: { query: '검색어', max: '개수 (선택, 1~10, 기본 5)' },
      search_news: { query: '뉴스 주제 (선택, 예: 인공지능. 없으면 오늘의 주요 뉴스)', max: '개수 (선택, 1~10, 기본 5)' },
    },
    configured: () => (key() ? null : NOT_CONFIGURED),
    // 432: plan limit, 433: pay-as-you-go limit. Both mean "stop", never retry.
    mapError: (err) =>
      err instanceof ApiError && (err.status === 432 || err.status === 433) ? { ok: false, error: '웹 검색 무료 사용 한도를 넘었습니다. 다음 달에 다시 사용할 수 있습니다.', code: 'quota_exceeded' } : null,
    handlers: {
      async search_web(ctx, args) {
        const query = str(args.query, 400)
        if (!query) return invalid('검색어가 필요합니다.')
        const r = await search(ctx, query, int(args.max, 5, 1, 10), { include_answer: 'basic' })
        const list = listSummary(`'${query}' 검색 결과`, r.items, (x) => line({ ...x, time: '' }))
        return { ok: true, summary: [r.answer, list].filter(Boolean).join('\n'), data: { items: r.items.map(({ title, link }) => ({ title, link })) } }
      },
      async search_news(ctx, args) {
        const query = str(args.query, 400)
        // One credit per search: 2 or 3 for a topic, 3 without. 20 results cost the same as 5, so ask for more and keep only articles.
        const max = int(args.max, 5, 1, 10)
        const options = { topic: 'general', country: 'south korea', include_published_date: true, time_range: query ? 'week' : 'day' }
        const find = (s: { query: string; include_domains: string[] }) => search(ctx, s.query, 20, { ...options, include_domains: s.include_domains })
        const found = await Promise.allSettled((query ? PRESS.map((include_domains) => ({ query, include_domains })) : TODAY).map(find))
        const lists = found.flatMap((f) => (f.status === 'fulfilled' ? [f.value.items] : []))
        if (!lists.length) throw (found[0] as PromiseRejectedResult).reason
        let items = pickNews(lists, query).slice(0, max)
        // Results vary between the same press searched in parts or whole; a third look often fills the gap.
        if (query && items.length < max) {
          const more = await find({ query, include_domains: PRESS.flat() }).catch(() => null)
          if (more) items = pickNews([...lists, more.items], query).slice(0, max)
        }
        return { ok: true, summary: listSummary(query ? `'${query}' 뉴스` : '오늘의 주요 뉴스', items, line), data: { items: items.map(({ title, time, link }) => ({ title, time, link })) } }
      },
    },
  })
}
