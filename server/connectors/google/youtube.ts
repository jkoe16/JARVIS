import type { AppConnector } from '../types.js'
import { plainText } from '../naver/news.js'
import { defineConnector, fetchJson, int, invalid, listSummary, NotConfiguredError, str } from '../rest.js'

/**
 * YouTube connector (official Data API v3, free daily quota; search is the expensive call). Read only: video search.
 * Env (server only): YOUTUBE_API_KEY. Public videos need no login, and Google refuses a login that asks for
 * YouTube and drive.file together, so YouTube stays out of the shared Google login.
 */
const API = 'https://www.googleapis.com/youtube/v3/search'
const NOT_CONFIGURED = 'YouTube API 키가 설정되지 않았습니다. 서버 환경변수 YOUTUBE_API_KEY를 등록하세요.'
type Env = Record<string, string | undefined>
type Item = { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }

export function youtubeConnector(fetchFn: typeof fetch = fetch, env: Env = process.env): AppConnector {
  const key = () => (env.YOUTUBE_API_KEY ?? '').trim()
  return defineConnector({
    id: 'youtube',
    name: 'YouTube',
    category: 'content',
    platforms: ['web', 'windows', 'android'],
    auth: 'api_key',
    keywords: ['유튜브', 'youtube', '영상', '동영상'],
    description: 'YouTube 공식 API로 영상을 찾아 링크를 보여 줍니다. 읽기 전용.',
    caps: 'search_videos:r:영상 검색',
    args: { search_videos: { query: '검색어', max: '개수 (선택, 1~10, 기본 5)' } },
    configured: () => (key() ? null : NOT_CONFIGURED),
    handlers: {
      async search_videos(ctx, args) {
        const query = str(args.query, 200)
        if (!query) return invalid('검색어가 필요합니다.')
        if (!key()) throw new NotConfiguredError(NOT_CONFIGURED)
        const q = new URLSearchParams({ part: 'snippet', type: 'video', q: query, maxResults: String(int(args.max, 5, 1, 10)) })
        const items = ((await fetchJson<{ items?: Item[] }>(fetchFn, `${API}?${q}`, { headers: { 'X-Goog-Api-Key': key() }, signal: ctx.signal })).items ?? [])
          .filter((x) => /^[\w-]+$/.test(x.id?.videoId ?? ''))
          .map((x) => ({ title: plainText(x.snippet?.title), channel: plainText(x.snippet?.channelTitle), link: `https://www.youtube.com/watch?v=${x.id!.videoId}` }))
        return { ok: true, summary: listSummary(`'${query}' 영상`, items, (x) => `${x.title}${x.channel ? ` (${x.channel})` : ''}\n  ${x.link}`), data: { items } }
      },
    },
  })
}
