/** YouTube tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConnectorManager } from '../manager.js'
import { run } from '../testkit.js'
import { youtubeConnector } from './youtube.js'

const U = 'user-a'
async function setup(reply: () => Response, env: Record<string, string> = { YOUTUBE_API_KEY: 'yt-key' }) {
  const calls: { url: URL; headers: Headers }[] = []
  const m = new ConnectorManager()
  m.register(
    youtubeConnector((async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(url)), headers: new Headers(init?.headers) })
      return reply()
    }) as typeof fetch, env),
  )
  return { m, calls, connected: await m.connect(U, 'youtube', ['read']) }
}

test('YouTube: 로그인 없이 API 키로 찾고, 키는 주소에 남기지 않는다', async () => {
  const s = await setup(() => Response.json({ items: [{ id: { videoId: 'abc_DEF-123' }, snippet: { title: 'A &amp; B', channelTitle: '채널' } }, { id: {}, snippet: { title: '채널 결과' } }] }))
  assert.equal(s.connected.ok, true)
  const r = await run(s.m, 'youtube', 'search_videos', { query: '요리', max: 3 })
  assert.equal((r as { summary: string }).summary, "'요리' 영상 1개\n· A & B (채널)\n  https://www.youtube.com/watch?v=abc_DEF-123")
  const call = s.calls.at(-1)!
  assert.equal(call.url.pathname, '/youtube/v3/search')
  assert.equal(call.url.searchParams.get('type'), 'video')
  assert.equal(call.headers.get('x-goog-api-key'), 'yt-key')
  assert.ok(!call.url.href.includes('yt-key'))
  assert.equal((await run(s.m, 'youtube', 'search_videos', {})).code, 'invalid_args')
})

test('YouTube: 하루 한도를 넘으면 한도 안내, 키가 없으면 연결 안 됨', async () => {
  const s = await setup(() => Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 }))
  assert.equal((await run(s.m, 'youtube', 'search_videos', { query: '요리' })).code, 'quota_exceeded')
  const off = await setup(() => Response.json({}), {})
  assert.equal(off.connected.ok, false)
  assert.match((off.connected as { error: string }).error, /YOUTUBE_API_KEY/)
})
