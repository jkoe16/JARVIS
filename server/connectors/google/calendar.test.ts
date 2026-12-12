/**
 * Google Calendar tests: the connector itself and through the task engine (chat/voice commands).
 * MOCK ONLY: a fake fetch stands in for Google and a fake planner for the AI; nothing is sent anywhere.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore, seoulNow, seoulToday } from '../../actions.js'
import { ConnectorManager } from '../manager.js'
import { memoryTokenStore } from '../tokenStore.js'
import { CALENDAR_SCOPES, calendarConnector, describeTime, listRange, newEvent, parseWhen } from './calendar.js'
import { GMAIL_SCOPES, gmailConnector } from './gmail.js'
import { GoogleOAuth } from './oauth.js'

const U = 'user-a'
const ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }
const NOW = new Date('2026-12-07T01:00:00Z') // Monday 10:00 in Seoul
const API_PATH = '/calendar/v3/calendars/primary'

const EVENTS: Record<string, unknown>[] = [
  { id: 'ev1', summary: '치과', start: { dateTime: '2026-12-11T15:00:00+09:00' }, end: { dateTime: '2026-12-11T16:00:00+09:00' } },
  { id: 'ev2', summary: '회의', location: '본사', start: { dateTime: '2026-12-08T10:00:00+09:00' }, end: { dateTime: '2026-12-08T11:00:00+09:00' } },
  { id: 'ev3', summary: '회의', start: { dateTime: '2026-12-09T10:00:00+09:00' }, end: { dateTime: '2026-12-09T11:00:00+09:00' } },
  { id: 'ev4', summary: '휴가', start: { date: '2026-12-24' }, end: { date: '2026-12-26' } },
  { id: 'ev5', summary: '동아리 모임', organizer: { self: false }, start: { dateTime: '2026-12-10T18:00:00+09:00' }, end: { dateTime: '2026-12-10T20:00:00+09:00' } },
]

type Call = { url: URL; init: RequestInit }
function setup(opts: { status?: number; error?: string } = {}) {
  const calls: Call[] = []
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    calls.push({ url, init })
    const reply = (json: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init.body))
      return reply({ access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: body.get('code') }) // test passes scopes via code
    }
    assert.match(String((init.headers as Record<string, string>).Authorization), /^Bearer at/)
    if (opts.status) return reply({ error: { message: opts.error ?? '' } }, opts.status)
    const p = url.pathname.replace(API_PATH, '')
    if (p === '/events' && init.method === 'POST') return reply({ id: 'new1', ...JSON.parse(String(init.body)) })
    if (p === '/events') {
      const q = url.searchParams.get('q')
      const min = Date.parse(url.searchParams.get('timeMin')!)
      const max = Date.parse(url.searchParams.get('timeMax')!)
      const items = EVENTS.filter((e) => {
        const s = e.start as { dateTime?: string; date?: string }
        const t = Date.parse(s.dateTime ?? `${s.date}T00:00:00+09:00`)
        return t >= min && t < max && (!q || String(e.summary).includes(q))
      })
      return reply({ items })
    }
    const id = p.replace('/events/', '')
    const ev = EVENTS.find((e) => e.id === id)
    if (!ev) return reply({}, 404)
    if (init.method === 'DELETE') return reply(null, 204)
    return reply(ev)
  }) as unknown as typeof fetch
  const oauth = new GoogleOAuth(memoryTokenStore(), ENV, fetchFn)
  const manager = new ConnectorManager({ timeoutMs: 1000 })
  manager.register(calendarConnector(oauth, fetchFn, () => NOW))
  manager.register(gmailConnector(oauth, fetchFn))
  /** Connect with these JARVIS scopes, completing the (fake) Google login. Returns the Google scopes asked for. */
  async function connect(scopes: string[], id = 'google-calendar') {
    const r = await manager.connect(U, id, scopes)
    if (r.ok) return []
    assert.equal(r.code, 'auth_required')
    const u = new URL(r.authUrl!)
    const asked = u.searchParams.get('scope')!.split(' ')
    await oauth.handleCallback(asked.join(' '), u.searchParams.get('state')!)
    assert.equal((await manager.connect(U, id, scopes)).ok, true)
    return asked
  }
  const api = (method: string, re: RegExp) => calls.filter((c) => (c.init.method ?? 'GET') === method && re.test(c.url.pathname))
  return { manager, oauth, calls, connect, api }
}

const result = (out: Awaited<ReturnType<ConnectorManager['execute']>>) => (out.status === 'done' ? out.results[0] : null)

test('날짜 해석: 한국 시간 기본, 잘못된 날짜 거부', () => {
  assert.equal(parseWhen('2026-12-11T15:00')?.at.toISOString(), '2026-12-11T06:00:00.000Z')
  assert.equal(parseWhen('2026-12-11T15:00:00Z')?.at.toISOString(), '2026-12-11T15:00:00.000Z')
  assert.equal(parseWhen('2026-12-11')?.allDay, true)
  for (const bad of ['2026-02-30', '2026-12-11T25:00', '내일', '1999-01-01', '2026-13-01']) assert.equal(parseWhen(bad), null, bad)
  assert.equal(seoulToday(NOW), '2026-12-07 (월)')
  assert.equal(seoulToday(new Date('2026-12-06T16:00:00Z')), '2026-12-07 (월)') // past midnight in Seoul
  assert.equal(seoulNow(NOW), '2026-12-07 (월) 10:00')
  assert.equal(seoulNow(new Date('2026-12-12T08:53:00Z')), '2026-12-12 (토) 17:53')
  assert.equal(describeTime({ dateTime: '2026-12-11T15:00:00+09:00' }, { dateTime: '2026-12-11T16:00:00+09:00' }), '12/11(금) 15:00~16:00')
  assert.equal(describeTime({ date: '2026-12-24' }, { date: '2026-12-26' }), '12/24(목)~12/25(금) 종일')
})

test('조회 범위: 비우면 오늘부터 7일, 날짜만이면 그날 포함, 순서 검증', () => {
  const r = listRange({}, NOW)
  assert.ok(r.ok && r.from.toISOString() === '2026-12-06T15:00:00.000Z' && r.to.toISOString() === '2026-12-13T15:00:00.000Z')
  const day = listRange({ from: '2026-12-08', to: '2026-12-08' }, NOW)
  assert.ok(day.ok && day.to.getTime() - day.from.getTime() === 24 * 3600_000)
  assert.equal(listRange({ from: '2026-12-09', to: '2026-12-08' }, NOW).ok, false)
  assert.equal(listRange({ from: 'tomorrow' }, NOW).ok, false)
  assert.equal(listRange({ from: '2026-01-01', to: '2027-12-31' }, NOW).ok, false)
})

test('등록 인자 검증', () => {
  const ok = newEvent({ summary: '치과', start: '2026-12-11T15:00' })
  assert.ok(ok.ok)
  assert.deepEqual(ok.event.start, { dateTime: '2026-12-11T15:00:00+09:00', timeZone: 'Asia/Seoul' })
  assert.deepEqual(ok.event.end, { dateTime: '2026-12-11T16:00:00+09:00', timeZone: 'Asia/Seoul' }) // 1 hour default
  const allDay = newEvent({ summary: '휴가', start: '2026-12-24', end: '2026-12-25' })
  assert.ok(allDay.ok && allDay.event.end.date === '2026-12-26') // inclusive -> exclusive
  assert.equal(newEvent({ start: '2026-12-11T15:00' }).ok, false)
  assert.equal(newEvent({ summary: 'x' }).ok, false)
  assert.equal(newEvent({ summary: 'x', start: '2026-12-11T15:00', end: '2026-12-11T14:00' }).ok, false)
  assert.equal(newEvent({ summary: 'x', start: '2026-12-11T15:00', end: '2026-12-11T15:00' }).ok, false)
  assert.equal(newEvent({ summary: 'x', start: '2026-12-11', end: '2026-12-11T15:00' }).ok, false)
  assert.equal(newEvent({ summary: 'x', start: '2026-02-30T10:00' }).ok, false)
  assert.equal(newEvent({ summary: 'a\nb', start: '2026-12-11T15:00' }).ok, false)
})

test('권한별 최소 범위를 점진적으로 요청, Gmail과 한 번의 로그인 공유', async () => {
  const s = setup()
  const first = await s.connect(['read'])
  assert.deepEqual(first, [CALENDAR_SCOPES.read])
  s.manager.setPermissions(U, 'google-calendar', { grant: ['write'] })
  const need = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'create_event', args: { summary: '치과', start: '2026-12-11T15:00' } }))
  assert.equal(need?.code, 'auth_required')
  const asked = new URL(need!.authUrl!).searchParams.get('scope')!.split(' ')
  assert.deepEqual(asked.sort(), [CALENDAR_SCOPES.read, CALENDAR_SCOPES.write].sort())
  await s.oauth.handleCallback(asked.join(' '), new URL(need!.authUrl!).searchParams.get('state')!)
  // Gmail now asks for its scope on top of the calendar ones (one Google account, merged consent).
  const g = await s.manager.connect(U, 'gmail', ['read'])
  assert.ok(!g.ok && g.authUrl)
  assert.deepEqual(new URL(g.authUrl).searchParams.get('scope')!.split(' ').sort(), [CALENDAR_SCOPES.read, CALENDAR_SCOPES.write, GMAIL_SCOPES.read].sort())
})

test('일정 조회 (모의 API): 기본 캘린더, 범위, 검색어', async () => {
  const s = setup()
  await s.connect(['read'])
  const out = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'list_events', args: { from: '2026-12-08', to: '2026-12-08' } }))
  assert.equal(out?.status, 'succeeded')
  assert.equal(out?.summary, '2026-12-08 일정 1개')
  assert.deepEqual((out?.data as { id: string; when: string }[]).map((e) => [e.id, e.when]), [['ev2', '12/8(화) 10:00~11:00']])
  const call = s.api('GET', /\/events$/)[0].url
  assert.equal(call.pathname, `${API_PATH}/events`)
  assert.equal(call.searchParams.get('singleEvents'), 'true')
  assert.equal(call.searchParams.get('timeMin'), '2026-12-07T15:00:00.000Z')
  const week = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'list_events', args: { query: '회의' } }))
  assert.equal((week?.data as unknown[]).length, 2)
  const bad = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'list_events', args: { from: '다음주' } }))
  assert.equal(bad?.code, 'invalid_args')
})

test('일정 등록: 참석자 없음, 초대 메일 없음(sendUpdates=none)', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  const out = result(
    await s.manager.execute(U, { connector: 'google-calendar', capability: 'create_event', args: { summary: '치과', start: '2026-12-11T15:00', attendees: 'x@y.com', location: '강남' } }),
  )
  assert.equal(out?.status, 'succeeded')
  assert.match(out?.summary ?? '', /일정 등록: 치과 \(12\/11\(금\) 15:00~16:00\)/)
  const post = s.api('POST', /\/events$/)[0]
  assert.equal(post.url.searchParams.get('sendUpdates'), 'none')
  const body = JSON.parse(String(post.init.body))
  assert.equal('attendees' in body, false)
  assert.deepEqual(Object.keys(body).sort(), ['end', 'location', 'start', 'summary'])
  const bad = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'create_event', args: { summary: 'x', start: '2026-12-11T15:00', end: '2026-12-11T14:00' } }))
  assert.equal(bad?.code, 'invalid_args')
  assert.equal(s.api('POST', /\/events$/).length, 1)
})

test('일정 삭제: 승인 전 API 호출 없음, 1개만 맞을 때만 삭제, 애매하면 거부', async () => {
  const s = setup()
  await s.connect(['read', 'dangerous'])
  const p = await s.manager.execute(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: '치과' } })
  assert.equal(p.status, 'needs_approval')
  assert.equal(s.calls.filter((c) => c.url.pathname.startsWith(API_PATH)).length, 0) // nothing touched before approval
  assert.ok(p.status === 'needs_approval')
  const done = result(await s.manager.approve(U, p.callId))
  assert.equal(done?.status, 'succeeded')
  assert.match(done?.summary ?? '', /일정 삭제: 치과/)
  const del = s.api('DELETE', /\/events\//)
  assert.equal(del.length, 1)
  assert.equal(del[0].url.pathname, `${API_PATH}/events/ev1`)
  assert.equal(del[0].url.searchParams.get('sendUpdates'), 'none')

  const many = await s.manager.execute(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: '회의' } })
  assert.ok(many.status === 'needs_approval')
  const amb = result(await s.manager.approve(U, many.callId))
  assert.equal(amb?.code, 'invalid_args')
  assert.match(amb?.error ?? '', /2개라 삭제하지 않았습니다/)
  const none = await s.manager.execute(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: '없는일정' } })
  assert.ok(none.status === 'needs_approval')
  assert.equal(result(await s.manager.approve(U, none.callId))?.code, 'not_found')
  const day = await s.manager.execute(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: '회의', date: '2026-12-09' } })
  assert.ok(day.status === 'needs_approval')
  assert.equal(result(await s.manager.approve(U, day.callId))?.status, 'succeeded')
  assert.equal(s.api('DELETE', /\/events\//).length, 2) // only the two single matches were deleted
  const badId = await s.manager.execute(U, { connector: 'google-calendar', capability: 'delete_event', args: { id: '../x' } })
  assert.ok(badId.status === 'needs_approval')
  assert.equal(result(await s.manager.approve(U, badId.callId))?.code, 'invalid_args')
})

test('할당량 초과(429/403 rateLimit)는 재시도 없이 중단', async () => {
  for (const [status, error] of [[429, ''], [403, 'rateLimitExceeded']] as const) {
    const s = setup({ status, error })
    await s.connect(['read'])
    const out = result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'list_events', args: {} }))
    assert.equal(out?.code, 'quota_exceeded')
    assert.equal(s.calls.filter((c) => c.url.pathname.startsWith(API_PATH)).length, 1)
  }
  const s = setup({ status: 403, error: 'accessNotConfigured' })
  await s.connect(['read'])
  assert.equal(result(await s.manager.execute(U, { connector: 'google-calendar', capability: 'list_events', args: {} }))?.code, 'permission_denied')
})

// ---- through the task engine ----

function engine() {
  const s = setup()
  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store: null,
    runs: memoryRunStore(),
    connectors: s.manager,
    now: () => NOW,
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  return { ...s, actions, prompts, plan: (json: object) => void (next = JSON.stringify(json)) }
}

test('엔진: 일정 조회는 바로 실행, 플래너에 오늘 날짜 제공', async () => {
  const e = engine()
  await e.connect(['read'])
  e.plan({ intent: 'action', goal: '내일 일정', steps: [{ tool: 'google-calendar.list_events', args: { from: '2026-12-08', to: '2026-12-08' } }] })
  const out = await e.actions.plan(U, '내일 일정 알려줘', '')
  assert.match(e.prompts[0], /\[오늘\] 2026-12-07 \(월\) 10:00, Asia\/Seoul/)
  assert.match(e.prompts[0], /google-calendar\.list_events/)
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded')
  assert.match(out.run.report, /· 12\/8\(화\) 10:00~11:00 회의 @본사/)
})

test('엔진: 일정 등록은 승인 카드 후 1번만 실행', async () => {
  const e = engine()
  await e.connect(['read', 'write'])
  e.plan({ intent: 'action', goal: '치과', steps: [{ tool: 'google-calendar.create_event', args: { summary: '치과', start: '2026-12-11T15:00' } }] })
  const out = await e.actions.plan(U, '금요일 3시에 치과 일정 잡아줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.match(out.run.steps[0].description, /제목: 치과/)
  assert.equal(e.api('POST', /\/events$/).length, 0)
  assert.equal((await e.actions.approve(U, out.run.id)).run?.status, 'succeeded')
  assert.equal((await e.actions.approve(U, out.run.id)).status, 409)
  assert.equal(e.api('POST', /\/events$/).length, 1)
})

test('엔진: 일정 삭제는 권한 없으면 거부, 있으면 화면 버튼으로만 승인', async () => {
  const e = engine()
  const notConnected = await e.actions.plan(U, '금요일 치과 일정 삭제해줘', '')
  assert.ok(notConnected.kind === 'run' && /Google Calendar가 연결되어 있지 않습니다/.test(notConnected.run.report))
  await e.connect(['read'])
  const noPerm = await e.actions.plan(U, '금요일 치과 일정 삭제해줘', '')
  assert.ok(noPerm.kind === 'run' && /삭제 권한을 켜고/.test(noPerm.run.report))
  assert.equal(e.prompts.length, 0) // never reached the planner

  await e.connect(['read', 'dangerous'])
  e.plan({ intent: 'action', goal: '치과 삭제', steps: [{ tool: 'google-calendar.delete_event', args: { query: '치과', date: '2026-12-11' } }] })
  const out = await e.actions.plan(U, '금요일 치과 일정 삭제해줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.equal(out.run.steps[0].risk, 'dangerous')
  assert.equal((await e.actions.approve(U, out.run.id, 'voice')).status, 403)
  assert.equal(e.api('DELETE', /\/events\//).length, 0)
  assert.equal((await e.actions.approve(U, out.run.id, 'button')).run?.status, 'succeeded')
  assert.equal(e.api('DELETE', /\/events\//).length, 1)
  // Other deletions stay blocked.
  const other = await e.actions.plan(U, '파일 삭제해줘', '')
  assert.ok(other.kind === 'run' && /실행할 수 없습니다/.test(other.run.report))
})

test('일정 삭제: 다른 사람이 만든 일정(초대받은 일정)은 지우지 않음', async () => {
  const s = setup()
  await s.connect(['read', 'dangerous'])
  const out = await s.manager.executeApproved(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: '동아리', date: '2026-12-10' } })
  const r = result(out)
  assert.equal(r?.status, 'failed')
  assert.match(r?.error ?? '', /다른 사람이 만든 일정/)
  assert.equal(s.api('DELETE', /\/events\//).length, 0)
})
