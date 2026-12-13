/** Tavily web search tests. MOCK ONLY: a fake fetch stands in for Tavily; nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConnectorManager } from '../manager.js'
import { fakeFetch, header, run, U, type Reply } from '../testkit.js'
import { tavilyConnector } from './tavily.js'

function setup(reply: Reply, env: Record<string, string> = { TAVILY_API_KEY: 'k' }) {
  const api = fakeFetch(() => reply)
  const m = new ConnectorManager({ timeoutMs: 1000 })
  m.register(tavilyConnector(api.fn, env))
  return { m, calls: api.calls }
}

test('웹 검색: 키가 없으면 설정 안내', async () => {
  const c = await setup({}, {}).m.connect(U, 'web-search')
  assert.ok(!c.ok && c.code === 'not_configured' && /TAVILY_API_KEY/.test(c.error))
})

test('웹 검색: 1크레딧 기본 검색으로 호출하고 답과 출처 링크를 보여준다', async () => {
  const s = setup({ json: { answer: '서울은 한국의 수도입니다.', results: [{ title: '서울', url: 'https://example.com/seoul', content: '...' }, { title: '나쁜 링크', url: 'javascript:alert(1)' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_web', { query: '한국 수도', max: 99 })
  assert.equal((r as { summary: string }).summary, "서울은 한국의 수도입니다.\n'한국 수도' 검색 결과 2개\n· 서울\n  https://example.com/seoul\n· 나쁜 링크")
  const body = JSON.parse(s.calls[0].body)
  assert.equal(body.search_depth, 'basic')
  assert.equal(body.max_results, 10)
  assert.equal(body.auto_parameters, false)
  assert.equal(header(s.calls[0], 'Authorization'), 'Bearer k')
})

test('웹 검색: 무료 한도(432, 433, 429)를 넘으면 한도 안내, 재시도 없음', async () => {
  for (const status of [432, 433, 429]) {
    const s = setup({ status, json: { detail: {} } })
    await s.m.connect(U, 'web-search')
    assert.equal((await run(s.m, 'web-search', 'search_web', { query: 'x' })).code, 'quota_exceeded')
    assert.equal(s.calls.length, 1)
  }
})

test('뉴스 검색: 최근 7일 뉴스만, 제목·한국 시간·링크를 보여준다', async () => {
  const s = setup({ json: { results: [{ title: 'AI 새 소식', url: 'https://news.example.com/1', published_date: 'Sat, 12 Dec 2026 08:53:00 GMT' }, { title: '날짜 없음', url: 'https://news.example.com/2' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_news', { query: '인공지능', max: 3 })
  assert.equal((r as { summary: string }).summary, "'인공지능' 뉴스 2개\n· AI 새 소식 (12/12(토) 17:53)\n  https://news.example.com/1\n· 날짜 없음\n  https://news.example.com/2")
  const body = JSON.parse(s.calls[0].body)
  assert.equal(body.topic, 'news')
  assert.equal(body.time_range, 'week')
  assert.equal(body.search_depth, 'basic') // 1 credit
  assert.equal(body.max_results, 3)
  assert.equal((await run(s.m, 'web-search', 'search_news', {})).code, 'invalid_args')
})
