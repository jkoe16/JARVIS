import type { AppConnector } from '../types.js'
import { defineConnector, fetchJson, int, invalid, listSummary, NotConfiguredError, ApiError, str } from '../rest.js'

/**
 * Web search (Tavily Search API). Read only. Env (server only): TAVILY_API_KEY.
 * Free plan: 1,000 credits a month without a card. Always "basic" depth = 1 credit per search;
 * auto_parameters stays off because it may switch to the 2-credit depth.
 */
const API = 'https://api.tavily.com/search'
const NOT_CONFIGURED = '웹 검색 API 키가 설정되지 않았습니다. 서버 환경변수 TAVILY_API_KEY를 등록하세요.'
type Env = Record<string, string | undefined>
type SearchResponse = { answer?: string; results?: { title?: string; url?: string; content?: string }[] }

export function tavilyConnector(fetchFn: typeof fetch = fetch, env: Env = process.env): AppConnector {
  const key = () => (env.TAVILY_API_KEY ?? '').trim()
  return defineConnector({
    id: 'web-search',
    name: '웹 검색',
    category: 'custom',
    platforms: ['web'],
    auth: 'api_key',
    keywords: ['웹검색', '인터넷', '인터넷검색', 'tavily'],
    description: 'Tavily로 인터넷을 검색해 짧은 답과 출처 링크를 보여 줍니다. 무료 한도는 월 1,000회입니다. 읽기 전용.',
    caps: 'search_web:r:웹 검색',
    args: { search_web: { query: '검색어', max: '개수 (선택, 1~10, 기본 5)' } },
    configured: () => (key() ? null : NOT_CONFIGURED),
    // 432: plan limit, 433: pay-as-you-go limit. Both mean "stop", never retry.
    mapError: (err) =>
      err instanceof ApiError && (err.status === 432 || err.status === 433) ? { ok: false, error: '웹 검색 무료 사용 한도를 넘었습니다. 다음 달에 다시 사용할 수 있습니다.', code: 'quota_exceeded' } : null,
    handlers: {
      async search_web(ctx, args) {
        const query = str(args.query, 400)
        if (!query) return invalid('검색어가 필요합니다.')
        if (!key()) throw new NotConfiguredError(NOT_CONFIGURED)
        const r = await fetchJson<SearchResponse>(fetchFn, API, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, max_results: int(args.max, 5, 1, 10), search_depth: 'basic', auto_parameters: false, include_answer: 'basic' }),
          signal: ctx.signal,
        })
        const items = (r.results ?? []).map((x) => ({ title: x.title?.trim() || '(제목 없음)', link: /^https?:\/\/[^\s"<>]+$/i.test(x.url ?? '') ? x.url! : '' }))
        // The link sits on its own line so voice can skip it.
        const list = listSummary(`'${query}' 검색 결과`, items, (x) => `${x.title}${x.link ? `\n  ${x.link}` : ''}`)
        return { ok: true, summary: [r.answer?.trim(), list].filter(Boolean).join('\n'), data: { items } }
      },
    },
  })
}
