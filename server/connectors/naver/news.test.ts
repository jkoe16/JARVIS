/** 네이버 뉴스 tests. MOCK ONLY: a fake fetch stands in for Naver; nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore } from '../../actions.js'
import { ConnectorManager } from '../manager.js'
import { fakeFetch, header, run, U } from '../testkit.js'
import { koreanTime, naverNewsConnector, plainText } from './news.js'

const DEV_ENV = { NAVER_CLIENT_ID: 'cid', NAVER_CLIENT_SECRET: 'csecret' }
const ITEMS = [
  {
    title: '<b>인공지능</b> 교육 &quot;확대&quot; &amp; 지원',
    originallink: 'https://news.example.com/a',
    link: 'https://n.news.naver.com/article/1',
    description: '정부가 <b>인공지능</b> 교육을 늘린다&#39;고 밝혔다.',
    pubDate: 'Sat, 12 Dec 2026 17:53:00 +0900',
  },
  { title: '두 번째 기사', originallink: 'https://news.example.com/b', link: 'javascript:alert(1)', description: '', pubDate: 'Fri, 11 Dec 2026 23:10:00 +0000' },
]

function setup(env: Record<string, string> = DEV_ENV, reply: { status?: number; json?: unknown } = { json: { total: 2, items: ITEMS } }) {
  const api = fakeFetch(() => reply)
  const m = new ConnectorManager({ timeoutMs: 1000 })
  m.register(naverNewsConnector(api.fn, env))
  return { m, calls: api.calls }
}

test('네이버 뉴스: 텍스트 정리와 한국 시간', () => {
  assert.equal(plainText(ITEMS[0].title), '인공지능 교육 "확대" & 지원')
  assert.equal(plainText(ITEMS[0].description), "정부가 인공지능 교육을 늘린다'고 밝혔다.")
  assert.equal(koreanTime(ITEMS[0].pubDate), '12/12(토) 17:53')
  assert.equal(koreanTime(ITEMS[1].pubDate), '12/12(토) 08:10') // UTC -> Seoul
  assert.equal(koreanTime('nope'), '')
})

test('네이버 뉴스: 키가 없으면 연결과 검색 모두 설정 안내', async () => {
  const s = setup({})
  const c = await s.m.connect(U, 'naver-news')
  assert.ok(!c.ok && c.code === 'not_configured' && /NAVER_CLIENT_ID/.test(c.error))
  assert.equal(s.calls.length, 0)
})

test('네이버 뉴스: 검색은 키 헤더와 최신순으로 호출, 제목·시간·링크 정리', async () => {
  const s = setup()
  assert.equal((await s.m.connect(U, 'naver-news')).ok, true)
  const r = await run(s.m, 'naver-news', 'search_news', { query: '인공지능', max: 3 })
  assert.ok(r.status === 'succeeded' && 'summary' in r)
  const call = s.calls[0]
  assert.equal(call.url.origin + call.url.pathname, 'https://openapi.naver.com/v1/search/news.json')
  assert.equal(call.url.searchParams.get('query'), '인공지능')
  assert.equal(call.url.searchParams.get('display'), '3')
  assert.equal(call.url.searchParams.get('sort'), 'date')
  assert.equal(header(call, 'X-Naver-Client-Id'), 'cid')
  assert.equal(header(call, 'X-Naver-Client-Secret'), 'csecret')
  assert.equal(
    r.summary,
    "'인공지능' 뉴스 2개\n· 인공지능 교육 \"확대\" & 지원 (12/12(토) 17:53)\n  https://n.news.naver.com/article/1\n· 두 번째 기사 (12/12(토) 08:10)\n  https://news.example.com/b",
  ) // a non-http link is never shown
})

test('네이버 뉴스: 정확도순, 개수 상한, 빈 검색어 거부, 결과 없음', async () => {
  const s = setup(DEV_ENV, { json: { total: 0, items: [] } })
  await s.m.connect(U, 'naver-news')
  const r = await run(s.m, 'naver-news', 'search_news', { query: '없는주제', sort: 'relevance', max: 99 })
  assert.equal(s.calls[0].url.searchParams.get('sort'), 'sim')
  assert.equal(s.calls[0].url.searchParams.get('display'), '10')
  assert.equal('summary' in r ? r.summary : '', "'없는주제' 뉴스: 없음")
  assert.equal((await run(s.m, 'naver-news', 'search_news', { query: '  ' })).code, 'invalid_args')
})

test('네이버 뉴스: API HUB 키가 있으면 API HUB 주소와 헤더 사용', async () => {
  const s = setup({ ...DEV_ENV, NAVER_API_HUB_KEY_ID: 'hid', NAVER_API_HUB_KEY: 'hkey' })
  await s.m.connect(U, 'naver-news')
  await run(s.m, 'naver-news', 'search_news', { query: 'AI' })
  const call = s.calls[0]
  assert.equal(call.url.origin + call.url.pathname, 'https://naverapihub.apigw.ntruss.com/search/v1/news')
  assert.equal(header(call, 'X-NCP-APIGW-API-KEY-ID'), 'hid')
  assert.equal(header(call, 'X-NCP-APIGW-API-KEY'), 'hkey')
  assert.equal(header(call, 'X-Naver-Client-Id'), '')
})

test('네이버 뉴스: 한도 초과와 잘못된 키는 재시도 없이 안내', async () => {
  const q = setup(DEV_ENV, { status: 429, json: { errorMessage: 'Rate limit', errorCode: '012' } })
  await q.m.connect(U, 'naver-news')
  assert.equal((await run(q.m, 'naver-news', 'search_news', { query: 'AI' })).code, 'quota_exceeded')
  assert.equal(q.calls.length, 1)
  const k = setup(DEV_ENV, { status: 401, json: { errorMessage: 'Authentication failed', errorCode: '024' } })
  await k.m.connect(U, 'naver-news')
  assert.equal((await run(k.m, 'naver-news', 'search_news', { query: 'AI' })).code, 'auth_required')
})

test('엔진: 뉴스 검색은 승인 없이 바로 실행, 연결 전에는 플래너에 도구 없음', async () => {
  const s = setup()
  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store: null,
    runs: memoryRunStore(),
    connectors: s.m,
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  next = JSON.stringify({ intent: 'unsupported', message: '네이버 뉴스가 연결되어 있지 않습니다.', steps: [] })
  await actions.plan(U, 'AI 뉴스 알려줘', '')
  assert.doesNotMatch(prompts[0], /naver-news\.search_news/)
  assert.match(prompts[0], /\[연결 안 된 앱\][^\n]*네이버 뉴스/)

  await s.m.connect(U, 'naver-news')
  next = JSON.stringify({ intent: 'action', goal: 'AI 뉴스', steps: [{ tool: 'naver-news.search_news', args: { query: 'AI', max: 2 } }] })
  const out = await actions.plan(U, 'AI 뉴스 2개 알려줘', '')
  assert.match(prompts[1], /naver-news\.search_news/)
  assert.ok(out.kind === 'run')
  assert.equal(out.run.needs_approval, false)
  assert.equal(out.run.status, 'succeeded')
  assert.match(out.run.report, /인공지능 교육/)
})
