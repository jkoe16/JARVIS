/** Weather tests. MOCK ONLY: a fake fetch stands in for Open-Meteo and a fake planner for the AI. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore, PLANNER_PROMPT } from './actions.js'
import { memoryReminderStore, reminderTools } from './reminders.js'
import { dustGrade, findPlace, skyKo, weatherTools } from './weather.js'

const U = 'user-a'
const NOW = new Date('2026-12-07T01:00:00Z') // Monday 10:00 in Seoul
const DAYS = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']

type Call = URL
// MET Norway shape (UTC times). 12/7 10:00 KST now, 12/7 15:00, then 12/8 KST: dry morning, 4 mm of rain at noon.
const met = (time: string, t: number, symbol_code: string, mm: number) => ({ time, data: { instant: { details: { air_temperature: t, apparent_air_temperature: t - 4 } }, next_1_hours: { summary: { symbol_code }, details: { precipitation_amount: mm } } } })
const MET = { properties: { timeseries: [met('2026-12-07T01:00:00Z', 2.6, 'clearsky_day', 0), met('2026-12-07T06:00:00Z', 6.8, 'fair_day', 0), met('2026-12-07T21:00:00Z', 1.2, 'cloudy', 0), met('2026-12-08T03:00:00Z', 8.9, 'rain', 4)] } }
function fakeFetch(opts: { geo?: Record<string, unknown[]>; down?: boolean; airDown?: boolean; limited?: boolean } = {}) {
  const calls: Call[] = []
  const fn = (async (input: string | URL) => {
    const url = new URL(String(input))
    calls.push(url)
    if (opts.down) return new Response('busy', { status: 503 })
    if (url.hostname === 'api.met.no') return Response.json(MET)
    if (opts.limited && url.hostname === 'api.open-meteo.com') return new Response('limit', { status: 429 })
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      const key = `${url.searchParams.get('name')}|${url.searchParams.get('countryCode') ?? ''}`
      return Response.json({ results: opts.geo?.[key] })
    }
    if (url.hostname === 'air-quality-api.open-meteo.com') {
      if (opts.airDown) return new Response('busy', { status: 503 })
      // 12/7: now PM10 42, PM2.5 20 (보통). 12/8: PM10 100 all day, PM2.5 30 (나쁨). Later days: no data (model covers ~5 days).
      const time = DAYS.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`))
      const pick = (t: string, a: number, b: number) => (t.startsWith('2026-12-07') ? a : t.startsWith('2026-12-08') ? b : null)
      return Response.json({ current: { pm10: 42.4, pm2_5: 19.6 }, hourly: { time, pm10: time.map((t) => pick(t, 40, 100)), pm2_5: time.map((t) => pick(t, 18, 30)) } })
    }
    return Response.json({
      current: { time: '2026-12-07T10:00', temperature_2m: 2.6, apparent_temperature: -1.4, weather_code: 0 },
      daily: {
        time: DAYS,
        weather_code: [0, 63, 3, 3, 71, 1, 2],
        temperature_2m_max: [6.8, 9.2, 5, 5, 1, 4, 4],
        temperature_2m_min: [-2.3, 3.1, 0, 0, -5, -1, -1],
        precipitation_probability_max: [10, 80, 20, 0, 60, 0, 0],
      },
    })
  }) as typeof fetch
  return { fn, calls }
}

function engine(fetchFn: typeof fetch) {
  let next = '{}'
  const actions = createActions({
    store: null,
    runs: memoryRunStore(),
    now: () => NOW,
    extraTools: [...reminderTools(memoryReminderStore(), () => NOW), ...weatherTools({ fetchFn, now: () => NOW, defaultPlace: '서울' })],
    generateJson: async () => next,
  })
  return { actions, plan: (json: object) => void (next = JSON.stringify(json)) }
}

test('날씨 코드와 지역: 한국 도시는 바로, 그 밖은 지역 검색 (국내 먼저)', async () => {
  assert.equal(skyKo(0), '맑음')
  assert.equal(skyKo(63), '비')
  assert.equal(skyKo(1234), '알 수 없음')
  const f = fakeFetch({ geo: { '파리|KR': [], '파리|': [{ name: '파리', latitude: 48.85, longitude: 2.35, country_code: 'FR' }], '가평|KR': [{ name: '가평군', latitude: 37.83, longitude: 127.51, country_code: 'KR' }] } })
  assert.deepEqual(await findPlace(f.fn, '부산광역시'), { name: '부산', lat: 35.1796, lon: 129.0756 })
  assert.equal(f.calls.length, 0) // built-in table, no lookup
  assert.deepEqual(await findPlace(f.fn, '가평'), { name: '가평군', lat: 37.83, lon: 127.51 })
  assert.deepEqual(await findPlace(f.fn, '파리'), { name: '파리(FR)', lat: 48.85, lon: 2.35 })
  assert.equal(f.calls[0].searchParams.get('countryCode'), 'KR')
  assert.equal(f.calls[0].searchParams.get('language'), 'ko')
  assert.ok('error' in (await findPlace(f.fn, '없는동네')))
})

test('엔진: "오늘 날씨" 승인 없이 바로 실행, 지금 기온·체감·최고최저·비 확률', async () => {
  const f = fakeFetch()
  const e = engine(f.fn)
  e.plan({ intent: 'action', goal: '오늘 날씨', steps: [{ tool: 'get_weather', args: {} }] })
  const out = await e.actions.plan(U, '오늘 날씨 어때', '')
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded')
  assert.match(out.run.report, /서울 오늘 12\/7\(월\): 지금 맑음, 3도 \(체감 -1도\), 최고 7도, 최저 -2도, 비 올 확률 10%, 미세먼지 보통 \(미세 42, 초미세 20\)\./)
  const forecast = f.calls.find((u) => u.hostname === 'api.open-meteo.com')!
  assert.equal(forecast.searchParams.get('timezone'), 'Asia/Seoul')
  assert.equal(forecast.searchParams.get('latitude'), '37.5665')
})

test('엔진: "내일 부산 비 와?" 내일 예보와 우산 안내', async () => {
  const e = engine(fakeFetch().fn)
  e.plan({ intent: 'action', goal: '내일 부산 날씨', steps: [{ tool: 'get_weather', args: { place: '부산', date: '2026-12-08' } }] })
  const out = await e.actions.plan(U, '내일 부산 비 와?', '')
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded')
  assert.match(out.run.report, /부산 내일 12\/8\(화\): 비, 최고 9도, 최저 3도, 비 올 확률 80%, 미세먼지 나쁨 \(미세 100, 초미세 30\)\. 우산을 챙기세요\. 마스크를 챙기세요\./)
})

test('엔진: 너무 먼 날짜·지난 날짜·모르는 지역·서비스 장애는 알기 쉽게 실패', async () => {
  const e = engine(fakeFetch({ geo: {} }).fn)
  for (const [args, re] of [
    [{ date: '2026-12-20' }, /7일 뒤\(2026-12-13\)까지만/],
    [{ date: '2026-12-06' }, /지난 날짜/],
    [{ date: '12월 8일' }, /날짜 형식/],
    [{ place: '없는동네' }, /'없는동네' 지역을 찾을 수 없습니다/],
  ] as const) {
    e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'get_weather', args }] })
    const out = await e.actions.plan(U, '날씨', '')
    assert.ok(out.kind === 'run' && out.run.status === 'rejected', JSON.stringify(args)) // checked before running
    assert.match(out.run.report, re)
  }
  const down = engine(fakeFetch({ down: true }).fn)
  down.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'get_weather', args: {} }] })
  const out = await down.actions.plan(U, '날씨', '')
  assert.ok(out.kind === 'run' && out.run.status === 'failed')
  assert.match(out.run.report, /날씨 정보를 가져오지 못했습니다 \(503\)/)
})

test('브리핑: 날씨가 맨 앞, 날씨가 안 돼도 나머지 조회는 실행', async () => {
  assert.match(PLANNER_PROMPT, /get_weather \{\} → google-calendar\.list_events/)
  const steps = [{ tool: 'get_weather', args: {} }, { tool: 'list_reminders', args: {} }]
  const ok = engine(fakeFetch().fn)
  ok.plan({ intent: 'action', goal: '오늘 브리핑', steps })
  const good = await ok.actions.plan(U, '오늘 브리핑', '')
  assert.ok(good.kind === 'run' && good.run.status === 'succeeded')
  assert.match(good.run.steps[0].result?.summary ?? '', /서울 오늘/)
  assert.match(good.run.steps[1].result?.summary ?? '', /대기 중인 알림이 없습니다/)

  const bad = engine(fakeFetch({ down: true }).fn)
  bad.plan({ intent: 'action', goal: '오늘 브리핑', steps })
  const out = await bad.actions.plan(U, '오늘 브리핑', '')
  assert.ok(out.kind === 'run')
  assert.equal(out.run.steps[0].result?.status, 'failed')
  assert.equal(out.run.steps[1].result?.status, 'succeeded')
})

test('미세먼지: 한국 예보 등급(둘 중 나쁜 쪽), 자료가 없거나 서비스가 안 되면 날씨만', async () => {
  assert.equal(dustGrade(30, 15), '좋음')
  assert.equal(dustGrade(31, 10), '보통')
  assert.equal(dustGrade(20, 36), '나쁨')
  assert.equal(dustGrade(151, 0), '매우나쁨')
  assert.equal(dustGrade(null, 76), '매우나쁨')
  assert.equal(dustGrade(null, null), null)

  const far = engine(fakeFetch().fn)
  far.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'get_weather', args: { date: '2026-12-11' } }] })
  const noData = await far.actions.plan(U, '금요일 날씨', '')
  assert.ok(noData.kind === 'run' && noData.run.status === 'succeeded')
  assert.match(noData.run.report, /비 올 확률 60%\. 우산을 챙기세요\./)
  assert.doesNotMatch(noData.run.report, /미세먼지/)

  const down = engine(fakeFetch({ airDown: true }).fn)
  down.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'get_weather', args: {} }] })
  const out = await down.actions.plan(U, '오늘 미세먼지 어때', '')
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded')
  assert.match(out.run.report, /비 올 확률 10%\./)
  assert.doesNotMatch(out.run.report, /미세먼지/)
})

test('예비 날씨: Open-Meteo 한도를 넘으면 MET Norway 예보로 답한다', async () => {
  const f = fakeFetch({ limited: true, airDown: true })
  const e = engine(f.fn)
  e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'get_weather', args: {} }, { tool: 'get_weather', args: { date: '2026-12-08' } }] })
  const out = await e.actions.plan(U, '오늘이랑 내일 날씨', '')
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded', JSON.stringify(out))
  // Today's forecast starts now, so the high and low cover only the rest of the day. There is no chance of rain, only an amount.
  assert.match(out.run.report, /서울 오늘 12\/7\(월\): 지금 맑음, 3도 \(체감 -1도\), 남은 시간 최고 7도, 최저 3도\./)
  assert.match(out.run.report, /서울 내일 12\/8\(화\): 비, 최고 9도, 최저 1도, 예상 강수량 4mm\. 우산을 챙기세요\./)
  assert.equal(f.calls.filter((u) => u.hostname === 'api.met.no').length, 1) // same place: kept for a while, not asked twice
})
