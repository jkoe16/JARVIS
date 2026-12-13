/** YouTube tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { YOUTUBE_SCOPES, youtubeConnector } from './youtube.js'

test('YouTube: 영상 제목·채널·링크를 보여주고 글자 기호를 되돌린다', async () => {
  const s = googleSetup(youtubeConnector, (url) =>
    url.pathname === '/youtube/v3/search' ? { json: { items: [{ id: { videoId: 'abc_DEF-123' }, snippet: { title: 'A &amp; B', channelTitle: '채널' } }, { id: {}, snippet: { title: '채널 결과' } }] } } : undefined,
  )
  assert.deepEqual(await s.connect(['read']), [YOUTUBE_SCOPES.read])
  const r = await run(s.m, 'youtube', 'search_videos', { query: '요리', max: 3 })
  assert.equal((r as { summary: string }).summary, "'요리' 영상 1개\n· A & B (채널)\n  https://www.youtube.com/watch?v=abc_DEF-123")
  assert.equal(s.apiCalls()[0].url.searchParams.get('type'), 'video')
  assert.equal((await run(s.m, 'youtube', 'search_videos', {})).code, 'invalid_args')
})

test('YouTube: 하루 한도를 넘으면 한도 안내', async () => {
  const s = googleSetup(youtubeConnector, () => ({ status: 403, json: { error: { errors: [{ reason: 'quotaExceeded' }] } } }))
  await s.connect(['read'])
  assert.equal((await run(s.m, 'youtube', 'search_videos', { query: '요리' })).code, 'quota_exceeded')
})
