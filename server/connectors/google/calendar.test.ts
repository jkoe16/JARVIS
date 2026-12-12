/**
 * Google Calendar connector tests. MOCK ONLY: a fake fetch stands in for Google and a fake planner stands in
 * for the AI; nothing touches a real calendar. Real testing needs the user's Google login (docs/connectors-google.md).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore } from '../../actions.js'
import { nowText, parseLocal, toZonedIso, zonedToMs } from '../../time.js'
import { ConnectorManager } from '../manager.js'
import { memoryTokenStore } from '../tokenStore.js'
import { calendarConnector, CALENDAR_SCOPES, eventBody, eventView, listRange } from './calendar.js'
import { GoogleOAuth } from './oauth.js'

const U = 'user-a'
const ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }
// Saturday 2026-12-12 17:53 in Seoul.
const NOW = Date.parse('2026-12-12T08:53:00Z')

type Ev = { id: string; summary: string; start: object; end: object; organizer?: { self: boolean } }
const EVENTS: Ev[] = [
  { id: 'e1', summary: '치과', start: { dateTime: '2026-12-13T10:00:00+09:00' }, end: { dateTime: '2026-12-13T11:00:00+09:00' }, organizer: { self: true } },
  { id: 'e2', summary: '팀 회의', start: { dateTime: '2026-12-13T15:00:00+09:00' }, end: { dateTime: '2026-12-13T16:00:00+09:00' }, organizer: { self: true } },
  { id: 'e3', summary: '팀 회의 준비', start: { dateTime: '2026-12-13T14:00:00+09:00' }, end: { dateTime: '2026-12-13T14:30:00+09:00' }, organizer: { self: true } },
  { id: 'e4', summary: '동아리 모임', start: { dateTime: '2026-12-13T18:00:00+09:00' }, end: { dateTime: '2026-12-13T20:00:00+09:00' }, organizer: { self: false } },
]

function setup() {
  const calls: { method: string; url: URL; body?: unknown }[] = []
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const body = init.body && url.hostname !== 'oauth2.googleapis.com' ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, url, body })
    const reply = (json: unknown, status = 200) => new Response(json === null ? null : JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const b = new URLSearchParams(String(init.body))
      return reply({ access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: b.get('code') }) // test passes scopes via code
    }
    const p = url.pathname.replace('/calendar/v3/calendars/primary/events', '')
    if (p === '' && method === 'GET') {
      const min = Date.parse(url.searchParams.get('timeMin')!)
      const max = Date.parse(url.searchParams.get('timeMax')!)
      return reply({ items: EVENTS.filter((e) => Date.parse((e.start as { dateTime: string }).dateTime) >= min && Date.parse((e.start as { dateTime: string }).dateTime) < max) })
    }
    if (p === '' && method === 'POST') return reply({ id: 'new1', ...(body as object) })
    if (p === '/new1' && method === 'GET') return reply({ id: 'new1', ...(calls.find((c) => c.method === 'POST' && c.url.hostname === 'www.googleapis.com')?.body as object) })
    if (p.startsWith('/') && method === 'DELETE') return reply(null, 204)
    return reply({}, 404)
  }) as unknown as typeof fetch
  const oauth = new GoogleOAuth(memoryTokenStore(), ENV, fetchFn)
  const manager = new ConnectorManager({ timeoutMs: 1000 })
  manager.register(calendarConnector(oauth, fetchFn, () => NOW))
  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store: null,
    runs: memoryRunStore(),
    connectors: manager,
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  async function connect(scopes: string[]) {
    const r = await manager.connect(U, 'google-calendar', scopes)
    if (r.ok) return
    assert.equal(r.code, 'auth_required')
    const u = new URL(r.authUrl!)
    await oauth.handleCallback(u.searchParams.get('scope')!, u.searchParams.get('state')!)
    assert.equal((await manager.connect(U, 'google-calendar', scopes)).ok, true)
  }
  const plan = (json: object) => {
    next = JSON.stringify(json)
  }
  const deletes = () => calls.filter((c) => c.method === 'DELETE')
  const posts = () => calls.filter((c) => c.method === 'POST' && c.url.hostname === 'www.googleapis.com')
  return { manager, actions, prompts, plan, connect, calls, deletes, posts }
}

test('시간: 서울 시간을 RFC 3339로, 날짜 검증, 프롬프트용 현재 시각', () => {
  assert.equal(toZonedIso(zonedToMs(2026, 12, 13, 15, 0)), '2026-12-13T15:00:00+09:00')
  assert.equal(toZonedIso(zonedToMs(2026, 1, 1, 0, 0)), '2026-01-01T00:00:00+09:00')
  assert.equal(nowText(NOW), '2026-12-12(토) 17:53 (Asia/Seoul)')
  assert.deepEqual(parseLocal('2026-12-13T09:30'), { year: 2026, month: 12, day: 13, hour: 9, minute: 30 })
  assert.equal(parseLocal('2026-02-30'), null)
  assert.equal(parseLocal('2026-12-13T25:00'), null)
  assert.equal(parseLocal('내일'), null)
})

test('조회 범위: 기본은 오늘부터 7일, 날짜만 쓴 끝 날짜는 그날 포함', () => {
  const d = listRange({}, NOW)
  assert.ok(d.ok && toZonedIso(d.min) === '2026-12-12T00:00:00+09:00' && toZonedIso(d.max) === '2026-12-19T00:00:00+09:00')
  const one = listRange({ from: '2026-12-13', to: '2026-12-13' }, NOW)
  assert.ok(one.ok && toZonedIso(one.min) === '2026-12-13T00:00:00+09:00' && toZonedIso(one.max) === '2026-12-14T00:00:00+09:00')
  assert.equal(listRange({ from: '2026-12-14', to: '2026-12-13' }, NOW).ok, false)
  assert.equal(listRange({ from: '다음주' }, NOW).ok, false)
})

test('등록 내용: 끝 시간 생략은 1시간, 날짜만이면 종일, 참석자 없음', () => {
  const t = eventBody({ title: '팀 회의', start: '2026-12-14T15:00' })
  assert.ok(t.ok)
  assert.deepEqual(t.body.start, { dateTime: '2026-12-14T15:00:00+09:00', timeZone: 'Asia/Seoul' })
  assert.deepEqual(t.body.end, { dateTime: '2026-12-14T16:00:00+09:00', timeZone: 'Asia/Seoul' })
  assert.equal('attendees' in t.body, false)
  assert.equal(t.text, '12/14(월) 15:00~16:00')
  const a = eventBody({ title: '크리스마스', start: '2026-12-25' })
  assert.ok(a.ok && (a.body.start as { date: string }).date === '2026-12-25' && (a.body.end as { date: string }).date === '2026-12-26')
  assert.equal(eventBody({ title: '', start: '2026-12-25' }).ok, false)
  assert.equal(eventBody({ title: 'x', start: '2026-12-14T15:00', end: '2026-12-14T14:00' }).ok, false)
  assert.equal(eventView({ id: 'x', summary: '여행', start: { date: '2026-12-24' }, end: { date: '2026-12-27' } }).when, '12/24(목) 종일 ~ 12/26(토)')
})

test('연결: 권한마다 필요한 Google 범위만 요청', async () => {
  const s = setup()
  const r = await s.manager.connect(U, 'google-calendar', ['read'])
  assert.ok(!r.ok && r.code === 'auth_required')
  const scope = new URL(r.authUrl!).searchParams.get('scope')!
  assert.equal(scope, CALENDAR_SCOPES.read)
  await s.connect(['read', 'write'])
  const view = s.manager.get(U, 'google-calendar')!
  assert.equal(view.state, 'connected')
  assert.equal(view.mode, 'real')
})

test('일정 확인: 바로 실행, 플래너에 현재 시각 전달, 목록 표시', async () => {
  const s = setup()
  await s.connect(['read'])
  s.plan({ intent: 'action', goal: '내일 일정', steps: [{ tool: 'google-calendar.list_events', args: { from: '2026-12-13', to: '2026-12-13' } }] })
  const out = await s.actions.plan(U, '내일 일정 알려줘', '')
  assert.match(s.prompts[0], /\[지금\] \d{4}-\d{2}-\d{2}\([일월화수목금토]\) \d{2}:\d{2} \(Asia\/Seoul\)/)
  assert.match(s.prompts[0], /google-calendar\.list_events/)
  assert.doesNotMatch(s.prompts[0], /google-calendar\.create_event/) // write permission off
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded' && !out.run.needs_approval)
  assert.match(out.run.report, /· 12\/13\(일\) 10:00~11:00 치과/)
  assert.match(out.run.report, /팀 회의 준비/)
  const q = s.calls.find((c) => c.method === 'GET' && c.url.hostname === 'www.googleapis.com')!.url
  assert.equal(q.searchParams.get('timeMin'), '2026-12-13T00:00:00+09:00')
  assert.equal(q.searchParams.get('singleEvents'), 'true')
})

test('일정 등록: 승인 전에는 아무것도 만들지 않고, 승인하면 1번만, 초대 메일 없음', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  s.plan({ intent: 'action', goal: '팀 회의 등록', steps: [{ tool: 'google-calendar.create_event', args: { title: '팀 회의', start: '2026-12-14T15:00', attendees: 'a@b.com' } }] })
  const out = await s.actions.plan(U, '월요일 3시에 팀 회의 잡아줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.match(out.run.steps[0].description, /일정 제목: 팀 회의/)
  assert.match(out.run.steps[0].description, /시작: 2026-12-14T15:00/)
  assert.equal(s.posts().length, 0)
  const ok = await s.actions.approve(U, out.run.id)
  assert.equal(ok.run?.status, 'succeeded', ok.run?.report)
  assert.match(ok.run!.report, /일정 등록 완료: 팀 회의 \(12\/14\(월\) 15:00~16:00\) \(저장 확인됨\)/)
  assert.equal(s.posts().length, 1)
  assert.equal(s.posts()[0].url.searchParams.get('sendUpdates'), 'none')
  assert.equal('attendees' in (s.posts()[0].body as object), false) // undeclared argument dropped
  assert.equal((await s.actions.approve(U, out.run.id)).status, 409)
  assert.equal(s.posts().length, 1)
})

test('일정 삭제: 연결 안 됨/권한 없음이면 거부, 그 외 삭제는 여전히 차단', async () => {
  const s = setup()
  const none = await s.actions.plan(U, '내일 치과 일정 취소해줘', '')
  assert.ok(none.kind === 'run' && none.run.status === 'rejected' && /Google Calendar가 연결되어 있지 않습니다/.test(none.run.report))
  await s.connect(['read', 'write'])
  const off = await s.actions.plan(U, '내일 치과 일정 삭제해줘', '')
  assert.ok(off.kind === 'run' && off.run.status === 'rejected' && /삭제 권한을 켜고/.test(off.run.report))
  const file = await s.actions.plan(U, '보고서 파일 삭제해줘', '')
  assert.ok(file.kind === 'run' && file.run.status === 'rejected' && /실행할 수 없습니다/.test(file.run.report))
  assert.equal(s.prompts.length, 0)
  assert.equal(s.deletes().length, 0)
})

test('일정 삭제: 화면 버튼으로만 승인, 정확히 1개일 때만 지우고 알림 메일 없음', async () => {
  const s = setup()
  await s.connect(['read', 'write', 'dangerous'])
  s.plan({ intent: 'action', goal: '치과 일정 삭제', steps: [{ tool: 'google-calendar.delete_event', args: { query: '치과', date: '2026-12-13' } }] })
  const out = await s.actions.plan(U, '내일 치과 일정 취소해줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.equal(out.run.steps[0].risk, 'dangerous')
  assert.equal((await s.actions.approve(U, out.run.id, 'voice')).status, 403)
  assert.equal(s.deletes().length, 0)
  const ok = await s.actions.approve(U, out.run.id, 'button')
  assert.equal(ok.run?.status, 'succeeded')
  assert.match(ok.run!.report, /일정 삭제 완료: 치과/)
  assert.equal(s.deletes().length, 1)
  assert.match(s.deletes()[0].url.pathname, /\/e1$/)
  assert.equal(s.deletes()[0].url.searchParams.get('sendUpdates'), 'none')
})

test('일정 삭제: 여러 개가 맞거나, 없거나, 남이 만든 일정이면 지우지 않음', async () => {
  const s = setup()
  await s.connect(['read', 'dangerous'])
  const ctx = (q: string) => s.manager.executeApproved(U, { connector: 'google-calendar', capability: 'delete_event', args: { query: q, date: '2026-12-13' } })
  const many = await ctx('팀 회의')
  assert.ok(many.status === 'done' && many.results[0].status === 'failed' && /2개라 지우지 않았습니다/.test(many.results[0].summary ?? many.results[0].error ?? ''))
  const missing = await ctx('수영')
  assert.ok(missing.status === 'done' && missing.results[0].status === 'failed')
  const other = await ctx('동아리')
  assert.ok(other.status === 'done' && other.results[0].status === 'failed' && /다른 사람이 만든 일정/.test(other.results[0].summary ?? other.results[0].error ?? ''))
  assert.equal(s.deletes().length, 0)
})
