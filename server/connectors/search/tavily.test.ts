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

test('뉴스 검색: 국내 언론사 두 묶음에서 최근 7일 기사, 제목·한국 시간·링크', async () => {
  const s = setup({ json: { results: [{ title: 'AI 새 소식', url: 'https://www.yna.co.kr/view/AKR20261212012300017', published_date: 'Sat, 12 Dec 2026 08:53:00 GMT' }, { title: '날짜 없음', url: 'https://www.mk.co.kr/article/12230394' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_news', { query: '인공지능', max: 3 })
  assert.equal((r as { summary: string }).summary, "'인공지능' 뉴스 2개\n· AI 새 소식 (12/12(토) 17:53)\n  https://www.yna.co.kr/view/AKR20261212012300017\n· 날짜 없음\n  https://www.mk.co.kr/article/12230394")
  const bodies = s.calls.map((c) => JSON.parse(c.body))
  assert.equal(bodies.length, 3)
  assert.equal(bodies[2].include_domains.length, 12) // only because 2 of 3 were found: once more in the whole press
  for (const body of bodies) {
    assert.equal(body.query, '인공지능')
    assert.equal(body.topic, 'general') // "news" returns almost only English articles
    assert.equal(body.country, 'south korea')
    assert.equal(body.time_range, 'week')
    assert.equal(body.search_depth, 'basic') // 1 credit
    assert.equal(body.max_results, 20)
  }
  assert.notDeepEqual(bodies[0].include_domains, bodies[1].include_domains)
})

test('뉴스 검색: 첫 화면·목록·사이트 이름뿐인 제목·같은 제목은 빼고, 말한 개수까지', async () => {
  const urls = [
    'https://www.ktv.go.kr/news/latest/list', 'https://www.yna.co.kr/theme/breaknews-history', 'https://www.donga.com/news/List/Enter/httpss?p=301&ymd=20261112', 'https://www.newsis.com', 'https://www.chosun.com/ADsection', 'https://sports.khan.co.kr/en/article/202612070951007', 'https://stock.mk.co.kr/price/news/KR7402340004?stock_code=KR7402340004',
    'https://www.hani.co.kr/arti/science/future/1291563.html', 'https://www.joongang.co.kr/article/25486355', 'https://news.kbs.co.kr/news/view.do?ncd=8737243',
    'https://www.chosun.com/economy/economy_general/2026/12/13/HADPMZ3XAVDWREQS5OE4JJ/',
  ]
  const s = setup({ json: { results: [...urls.map((url, i) => ({ title: `제목 ${i}`, url })), { title: '제목 8', url: 'https://copy.example.com/view/999999' }, { title: 'KBS 뉴스', url: 'https://news.kbs.co.kr/news/pc/view/view.do?ncd=8735072' }] } })
  await s.m.connect(U, 'web-search')
  const links = async (max: number) => ((await run(s.m, 'web-search', 'search_news', { query: 'AI', max })) as { data: { items: { link: string }[] } }).data.items.map((i) => i.link)
  assert.deepEqual(await links(10), urls.slice(7))
  assert.deepEqual(await links(2), urls.slice(7, 9))
})

test('뉴스 검색: 관계없는 기사는 빼고 제목에 주제가 나오는 기사를 먼저, 개수가 차면 검색은 두 번만', async () => {
  const at = (n: number) => `https://www.khan.co.kr/article/20261208060007${n}`
  const s = setup({ json: { results: [{ title: '광고 몸값의 비밀', url: at(1), content: '스타 마케팅' }, { title: '미국 프로축구', url: at(3), content: 'LAFC의 손흥민이' }, { title: '손흥민 득점력', url: at(2) }] } })
  await s.m.connect(U, 'web-search')
  const r = (await run(s.m, 'web-search', 'search_news', { query: '손흥민', max: 2 })) as { data: { items: { link: string }[] } }
  assert.deepEqual(r.data.items.map((i) => i.link), [at(2), at(3)])
  assert.equal(s.calls.length, 2)
})

test('뉴스 검색: 주제가 없으면 최근 하루의 주요 뉴스', async () => {
  const s = setup({ json: { results: [{ title: '기사', url: 'https://www.yna.co.kr/view/AKR20261212012300017' }] } })
  await s.m.connect(U, 'web-search')
  const r = await run(s.m, 'web-search', 'search_news', {})
  assert.match((r as { summary: string }).summary, /^오늘의 주요 뉴스 1개\n/)
  const bodies = s.calls.map((c) => JSON.parse(c.body))
  assert.deepEqual(bodies.map((b) => b.query), ['대통령', '경찰', '경제']) // politics, incidents, economy: one alone often finds nothing
  for (const b of bodies) assert.equal(b.time_range, 'day')
})

test('뉴스 검색: 한 묶음이 실패해도 다른 묶음의 기사를 보여주고, 둘 다 실패하면 이유를 알린다', async () => {
  const ok: Reply = { json: { results: [{ title: '기사', url: 'https://www.yna.co.kr/view/AKR20261212012300017' }] } }
  for (const [second, want] of [[ok, 'done'], [{ status: 432, json: {} }, 'failed']] as const) {
    let n = 0
    const api = fakeFetch(() => (n++ ? second : { status: 432, json: {} }))
    const m = new ConnectorManager({ timeoutMs: 1000 })
    m.register(tavilyConnector(api.fn, { TAVILY_API_KEY: 'k' }))
    await m.connect(U, 'web-search')
    const r = (await run(m, 'web-search', 'search_news', { query: '기사' })) as { summary?: string; code?: string }
    if (want === 'done') assert.match(r.summary ?? '', /뉴스 1개/)
    else assert.equal(r.code, 'quota_exceeded')
  }
})
