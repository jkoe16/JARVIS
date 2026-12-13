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
  const s = setup({ json: { results: [{ title: 'AI 새 소식', url: 'https://news.example.com/view/100001', published_date: 'Sat, 12 Dec 2026 08:53:00 GMT' }, { title: '날짜 없음', url: 'https://news.example.com/view/100002' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_news', { query: '인공지능', max: 3 })
  assert.equal((r as { summary: string }).summary, "'인공지능' 뉴스 2개\n· AI 새 소식 (12/12(토) 17:53)\n  https://news.example.com/view/100001\n· 날짜 없음\n  https://news.example.com/view/100002")
  const body = JSON.parse(s.calls[0].body)
  assert.equal(body.topic, 'news')
  assert.equal(body.time_range, 'week')
  assert.equal(body.search_depth, 'basic') // 1 credit
  assert.equal(body.max_results, 20) // same price as 3; leaves enough after the filter
  assert.equal(body.filter_by_published_date, true)
})

test('뉴스 검색: 언론사 첫 화면·목록·백과사전과 같은 제목은 빼고 기사만, 말한 개수까지', async () => {
  const urls = [
    'https://www.ktv.go.kr/news/latest/list', 'https://www.yna.co.kr/theme/breaknews-history', 'https://www.donga.com/news/List', 'https://www.newsis.com',
    'https://news.example.com/list?date=20261213', 'https://namu.wiki/w/%EA%B0%95%EC%9D%B8%EA%B3%B5', 'https://ko.wikipedia.org/wiki/123456',
    'https://www.hani.co.kr/arti/science/future/1291563.html', 'https://www.joongang.co.kr/article/25486355', 'https://www.yna.co.kr/view/AKR20261212012300017',
    'https://www.ktv.go.kr/news/view?content_id=712345', 'https://example.com/tech/openai-ships-a-new-model', 'https://www.bbc.com/news/articles/c4g8zk2lwq9o',
  ]
  const s = setup({ json: { results: [...urls.map((url, i) => ({ title: `제목 ${i}`, url })), { title: '제목 7', url: 'https://copy.example.com/view/999999' }] } })
  await s.m.connect(U, 'web-search')
  const links = async (max: number) => ((await run(s.m, 'web-search', 'search_news', { query: 'AI', max })) as { data: { items: { link: string }[] } }).data.items.map((i) => i.link)
  assert.deepEqual(await links(10), urls.slice(7))
  assert.deepEqual(await links(2), urls.slice(7, 9))
  assert.ok(JSON.parse(s.calls[0].body).exclude_domains.includes('namu.wiki'))
})

test('뉴스 검색: 주제가 없으면 주요 언론사의 최근 하루 기사', async () => {
  const s = setup({ json: { results: [{ title: '기사', url: 'https://www.yna.co.kr/view/AKR20261212012300017' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_news', {})
  assert.match((r as { summary: string }).summary, /^오늘의 주요 뉴스 1개\n/)
  const body = JSON.parse(s.calls[0].body)
  assert.equal(body.time_range, 'day')
  assert.ok(body.include_domains.includes('yna.co.kr'))
})
