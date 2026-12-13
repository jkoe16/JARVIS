import type { AppConnector } from '../types.js'
import { plainText } from '../naver/news.js'
import { defineConnector, int, invalid, listSummary, str } from '../rest.js'
import { googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/** YouTube connector (official Data API v3, free daily quota; search is the expensive call). Read only: video search. */
const API = 'https://www.googleapis.com/youtube/v3/search'
export const YOUTUBE_SCOPES: Record<string, string> = { read: 'https://www.googleapis.com/auth/youtube.readonly' }
type Item = { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }

export function youtubeConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, YOUTUBE_SCOPES, fetchFn)
  return defineConnector({
    id: 'youtube',
    name: 'YouTube',
    category: 'content',
    platforms: ['web', 'windows', 'android'],
    auth: 'oauth',
    keywords: ['유튜브', 'youtube', '영상', '동영상'],
    description: 'YouTube 공식 API로 영상을 찾아 링크를 보여 줍니다. 읽기 전용.',
    caps: 'search_videos:r:영상 검색',
    args: { search_videos: { query: '검색어', max: '개수 (선택, 1~10, 기본 5)' } },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async search_videos(ctx, args) {
        const query = str(args.query, 200)
        if (!query) return invalid('검색어가 필요합니다.')
        const q = new URLSearchParams({ part: 'snippet', type: 'video', q: query, maxResults: String(int(args.max, 5, 1, 10)) })
        const items = ((await g.call<{ items?: Item[] }>(ctx, 'read', `${API}?${q}`)).items ?? [])
          .filter((x) => /^[\w-]+$/.test(x.id?.videoId ?? ''))
          .map((x) => ({ title: plainText(x.snippet?.title), channel: plainText(x.snippet?.channelTitle), link: `https://www.youtube.com/watch?v=${x.id!.videoId}` }))
        return { ok: true, summary: listSummary(`'${query}' 영상`, items, (x) => `${x.title}${x.channel ? ` (${x.channel})` : ''}\n  ${x.link}`), data: { items } }
      },
    },
  })
}
