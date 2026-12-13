import { parseCaps } from '../catalog.js'
import type { AppConnector, Args, Capability, ConnectorContext, ExecResult } from '../types.js'
import { GoogleAuthError, type GoogleOAuth } from './oauth.js'

/**
 * Google Calendar connector (real, official Google Calendar API v3, free quota).
 * Primary calendar only. Never adds attendees and never sends invitations (sendUpdates=none).
 * Least privilege, per JARVIS permission:
 *   read      -> calendar.events.readonly (list)
 *   write     -> calendar.events          (create)
 *   dangerous -> calendar.events          (delete; always needs the user's approval in ConnectorManager)
 */
const API = 'https://www.googleapis.com/calendar/v3/calendars/primary'
export const CALENDAR_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/calendar.events.readonly',
  write: 'https://www.googleapis.com/auth/calendar.events',
  dangerous: 'https://www.googleapis.com/auth/calendar.events',
}
export const TIME_ZONE = 'Asia/Seoul'
const KST_MS = 9 * 3600_000 // Asia/Seoul has no daylight saving time
const DAY_MS = 24 * 3600_000
const MAX_RESULTS = 25
const MAX_RANGE_DAYS = 366
const DEFAULT_DAYS = 7
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

type EventTime = { date?: string; dateTime?: string; timeZone?: string }
type Event = { id: string; summary?: string; location?: string; status?: string; start?: EventTime; end?: EventTime; organizer?: { self?: boolean } }

class CalendarError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const pad = (n: number) => String(n).padStart(2, '0')

/** A point in time, or a whole day (allDay: the instant is that day's 00:00 in Seoul). */
export type When = { at: Date; allDay: boolean }

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/

/**
 * Parses 'YYYY-MM-DD' (all day) or 'YYYY-MM-DDTHH:mm[:ss][Z|+hh:mm]'. No offset = Seoul time.
 * Rejects impossible dates (2026-02-30, 25:00) and years outside 2000-2100.
 */
export function parseWhen(v: string): When | null {
  const d = DATE_RE.exec(v)
  const t = d ? null : DATETIME_RE.exec(v)
  const m = d ?? t
  if (!m) return null
  const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const [h, mi, s] = t ? [Number(t[4]), Number(t[5]), Number(t[6] ?? 0)] : [0, 0, 0]
  if (y < 2000 || y > 2100 || h > 23 || mi > 59 || s > 59) return null
  const utc = Date.UTC(y, mo - 1, day, h, mi, s)
  const check = new Date(utc)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== day) return null
  const zone = t?.[7]
  let offset = KST_MS
  if (zone === 'Z') offset = 0
  else if (zone) {
    const z = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)!
    offset = (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 3600_000 + Number(z[3]) * 60_000)
  }
  return { at: new Date(utc - offset), allDay: Boolean(d) }
}

/** Seoul wall-clock parts of an instant. */
function kst(at: Date) {
  const k = new Date(at.getTime() + KST_MS)
  return { y: k.getUTCFullYear(), m: k.getUTCMonth() + 1, d: k.getUTCDate(), h: k.getUTCHours(), mi: k.getUTCMinutes(), wd: k.getUTCDay() }
}
const kstDate = (at: Date) => {
  const p = kst(at)
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`
}
const kstDateTime = (at: Date) => {
  const p = kst(at)
  return `${kstDate(at)}T${pad(p.h)}:${pad(p.mi)}:00+09:00`
}
/** 00:00 in Seoul of the day containing `at`. */
const startOfKstDay = (at: Date) => parseWhen(kstDate(at))!.at

/** "12/7(월) 15:00~16:00", "12/7(월) 종일" */
export function describeTime(start?: EventTime, end?: EventTime): string {
  const day = (at: Date) => {
    const p = kst(at)
    return `${p.m}/${p.d}(${WEEKDAYS[p.wd]})`
  }
  const clock = (at: Date) => {
    const p = kst(at)
    return `${pad(p.h)}:${pad(p.mi)}`
  }
  if (start?.date) {
    const s = parseWhen(start.date)
    if (!s) return start.date
    const lastDay = end?.date ? parseWhen(end.date) : null // end.date is exclusive
    const last = lastDay ? new Date(lastDay.at.getTime() - DAY_MS) : s.at
    return last.getTime() > s.at.getTime() ? `${day(s.at)}~${day(last)} 종일` : `${day(s.at)} 종일`
  }
  if (!start?.dateTime) return ''
  const s = new Date(start.dateTime)
  const e = end?.dateTime ? new Date(end.dateTime) : null
  if (!e || Number.isNaN(e.getTime())) return `${day(s)} ${clock(s)}`
  return kstDate(s) === kstDate(e) ? `${day(s)} ${clock(s)}~${clock(e)}` : `${day(s)} ${clock(s)}~${day(e)} ${clock(e)}`
}

const view = (e: Event) => ({
  id: e.id,
  summary: e.summary || '(제목 없음)',
  when: describeTime(e.start, e.end),
  allDay: Boolean(e.start?.date),
  start: e.start?.dateTime ?? e.start?.date ?? '',
  end: e.end?.dateTime ?? e.end?.date ?? '',
  ...(e.location ? { location: e.location } : {}),
})

/** Time range for listing. Empty = today..+7 days. A date-only `to` includes that whole day. */
export function listRange(args: Args, now: Date): { ok: true; from: Date; to: Date } | { ok: false; error: string } {
  const fromRaw = str(args.from, 40)
  const toRaw = str(args.to, 40)
  const f = fromRaw ? parseWhen(fromRaw) : { at: startOfKstDay(now), allDay: true }
  if (!f) return { ok: false, error: `시작 날짜 형식이 올바르지 않습니다: ${fromRaw} (예: 2026-12-07 또는 2026-12-07T15:00)` }
  const t = toRaw ? parseWhen(toRaw) : { at: new Date(f.at.getTime() + DEFAULT_DAYS * DAY_MS), allDay: false }
  if (!t) return { ok: false, error: `끝 날짜 형식이 올바르지 않습니다: ${toRaw} (예: 2026-12-07 또는 2026-12-07T18:00)` }
  const to = t.allDay ? new Date(t.at.getTime() + DAY_MS) : t.at
  if (to.getTime() <= f.at.getTime()) return { ok: false, error: '끝 날짜가 시작 날짜보다 뒤여야 합니다.' }
  if (to.getTime() - f.at.getTime() > MAX_RANGE_DAYS * DAY_MS) return { ok: false, error: `한 번에 ${MAX_RANGE_DAYS}일까지만 조회할 수 있습니다.` }
  return { ok: true, from: f.at, to }
}

type NewEvent = { summary: string; description: string; location: string; start: EventTime; end: EventTime }

/**
 * Event to create. start/end are Seoul time unless an offset is given.
 * Timed: end empty = 1 hour later. All day: end is the last day (inclusive), empty = same day.
 */
export function newEvent(args: Args): { ok: true; event: NewEvent } | { ok: false; error: string } {
  const summary = str(args.summary, 200)
  if (!summary) return { ok: false, error: '일정 제목이 필요합니다.' }
  if (/[\r\n]/.test(summary)) return { ok: false, error: '일정 제목에 줄바꿈을 넣을 수 없습니다.' }
  const startRaw = str(args.start, 40)
  const endRaw = str(args.end, 40)
  if (!startRaw) return { ok: false, error: '시작 날짜·시간이 필요합니다. (예: 2026-12-11T15:00)' }
  const s = parseWhen(startRaw)
  if (!s) return { ok: false, error: `시작 날짜·시간 형식이 올바르지 않습니다: ${startRaw} (예: 2026-12-11T15:00)` }
  const e = endRaw ? parseWhen(endRaw) : s.allDay ? s : { at: new Date(s.at.getTime() + 3600_000), allDay: false }
  if (!e) return { ok: false, error: `종료 날짜·시간 형식이 올바르지 않습니다: ${endRaw} (예: 2026-12-11T16:00)` }
  if (s.allDay !== e.allDay) return { ok: false, error: '종일 일정은 시작과 종료를 모두 날짜로, 시간 일정은 모두 날짜+시간으로 적어 주세요.' }
  const description = typeof args.description === 'string' ? args.description.trim().slice(0, 8000) : ''
  const location = str(args.location, 300)
  if (s.allDay) {
    if (e.at.getTime() < s.at.getTime()) return { ok: false, error: '종료 날짜가 시작 날짜보다 앞설 수 없습니다.' }
    const endExclusive = new Date(e.at.getTime() + DAY_MS)
    return { ok: true, event: { summary, description, location, start: { date: kstDate(s.at) }, end: { date: kstDate(endExclusive) } } }
  }
  if (e.at.getTime() <= s.at.getTime()) return { ok: false, error: '종료 시간이 시작 시간보다 뒤여야 합니다.' }
  if (e.at.getTime() - s.at.getTime() > 31 * DAY_MS) return { ok: false, error: '일정 길이는 31일까지만 등록할 수 있습니다.' }
  return {
    ok: true,
    event: { summary, description, location, start: { dateTime: kstDateTime(s.at), timeZone: TIME_ZONE }, end: { dateTime: kstDateTime(e.at), timeZone: TIME_ZONE } },
  }
}

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,1024}$/

export function calendarConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch, now: () => Date = () => new Date()): AppConnector {
  const scopesFor = (granted: Iterable<string>) => {
    const s = [...new Set([...granted].map((x) => CALENDAR_SCOPES[x]).filter(Boolean))]
    return s.length ? s : [CALENDAR_SCOPES.read]
  }

  async function call<T>(ctx: ConnectorContext, scope: string, path: string, init: RequestInit = {}): Promise<T> {
    const token = await oauth.accessToken(ctx.userId, [CALENDAR_SCOPES[scope]])
    const res = await fetchFn(`${API}${path}`, {
      ...init,
      signal: ctx.signal,
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new CalendarError(res.status, text.slice(0, 300))
    }
    const text = await res.text().catch(() => '') // DELETE answers 204 with no body
    return (text ? JSON.parse(text) : {}) as T
  }

  const eventsQuery = (from: Date, to: Date, max: number, query: string) => {
    const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: String(max), timeZone: TIME_ZONE })
    if (query) q.set('q', query)
    return q
  }

  async function list(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const r = listRange(args, now())
    if (!r.ok) return { ok: false, error: r.error, code: 'invalid_args' }
    const query = str(args.query, 200)
    const max = Math.min(Math.max(Number(args.max) || 10, 1), MAX_RESULTS)
    const out = await call<{ items?: Event[] }>(ctx, 'read', `/events?${eventsQuery(r.from, r.to, max, query)}`)
    const events = (out.items ?? []).filter((e) => e.status !== 'cancelled').map(view)
    const lastDay = new Date(r.to.getTime() - 1)
    const range = kstDate(r.from) === kstDate(lastDay) ? kstDate(r.from) : `${kstDate(r.from)} ~ ${kstDate(lastDay)}`
    const head = `${range}${query ? ` '${query}'` : ''} 일정`
    return { ok: true, summary: events.length ? `${head} ${events.length}개` : `${head}: 없음`, data: events }
  }

  async function create(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const c = newEvent(args)
    if (!c.ok) return { ok: false, error: c.error, code: 'invalid_args' }
    const { summary, description, location, start, end } = c.event
    // Only these fields: no attendees, so nobody is invited or emailed.
    const body = { summary, start, end, ...(description ? { description } : {}), ...(location ? { location } : {}) }
    const e = await call<Event>(ctx, 'write', '/events?sendUpdates=none', { method: 'POST', body: JSON.stringify(body) })
    return { ok: true, summary: `일정 등록: ${summary} (${describeTime(start, end)})`, data: view({ ...body, ...e, id: e.id }) }
  }

  async function remove(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const id = str(args.id, 1024)
    const query = str(args.query, 200)
    let target: Event
    if (id) {
      if (!EVENT_ID_RE.test(id)) return { ok: false, error: '일정 ID 형식이 올바르지 않습니다.', code: 'invalid_args' }
      target = await call<Event>(ctx, 'dangerous', `/events/${id}`)
    } else {
      if (!query) return { ok: false, error: '삭제할 일정의 제목(검색어)이나 ID가 필요합니다.', code: 'invalid_args' }
      // Only upcoming events (or that day's, when a date is given) are searched.
      const dateRaw = str(args.date, 40)
      let from = now()
      let to = new Date(from.getTime() + MAX_RANGE_DAYS * DAY_MS)
      if (dateRaw) {
        const d = parseWhen(dateRaw)
        if (!d) return { ok: false, error: `날짜 형식이 올바르지 않습니다: ${dateRaw} (예: 2026-12-11)`, code: 'invalid_args' }
        from = startOfKstDay(d.at)
        to = new Date(from.getTime() + DAY_MS)
      }
      const out = await call<{ items?: Event[] }>(ctx, 'dangerous', `/events?${eventsQuery(from, to, 10, query)}`)
      const found = (out.items ?? []).filter((e) => e.status !== 'cancelled')
      if (!found.length) return { ok: false, error: `'${query}'에 맞는 ${dateRaw ? `${dateRaw} ` : '다가오는 '}일정이 없습니다. 삭제하지 않았습니다.`, code: 'not_found' }
      if (found.length > 1) {
        const names = found.slice(0, 5).map((e) => `${describeTime(e.start, e.end)} ${e.summary || '(제목 없음)'}`).join(', ')
        return { ok: false, error: `'${query}'에 맞는 일정이 ${found.length}개라 삭제하지 않았습니다 (${names}). 날짜나 제목을 더 정확히 말해 주세요.`, code: 'invalid_args' }
      }
      target = found[0]
    }
    // Someone else's event (an invitation): JARVIS never deletes it; the user can decline it in Google Calendar.
    if (target.organizer && target.organizer.self === false)
      return { ok: false, error: `'${target.summary || '(제목 없음)'}'은(는) 다른 사람이 만든 일정이라 삭제하지 않았습니다. Google Calendar에서 직접 거절하거나 지워 주세요.`, code: 'permission_denied' }
    await call(ctx, 'dangerous', `/events/${target.id}?sendUpdates=none`, { method: 'DELETE' })
    return { ok: true, summary: `일정 삭제: ${target.summary || '(제목 없음)'} (${describeTime(target.start, target.end)})`, data: { id: target.id } }
  }

  const handlers: Record<string, (ctx: ConnectorContext, args: Args) => Promise<ExecResult>> = {
    list_events: list,
    create_event: create,
    delete_event: remove,
  }

  return {
    info: {
      id: 'google-calendar',
      name: 'Google Calendar',
      category: 'google',
      platforms: ['web', 'android'],
      mode: 'real',
      auth: 'oauth',
      keywords: ['구글캘린더', '캘린더', '일정', '스케줄', '약속'],
      description: 'Google Calendar 공식 API. 기본 캘린더만 쓰고 초대 메일은 보내지 않습니다. 삭제는 항상 승인 후 실행합니다.',
      capabilities: parseCaps('list_events:r:일정 조회 create_event:w:일정 등록 delete_event:d:일정 삭제').map((c): Capability => ({
        ...c,
        args:
          c.name === 'list_events'
            ? {
                from: '시작 (YYYY-MM-DD 또는 YYYY-MM-DDTHH:mm, 한국 시간, 비우면 오늘)',
                to: '끝 (YYYY-MM-DD면 그날 포함, 비우면 시작부터 7일)',
                query: '검색어 (선택)',
                max: `최대 개수 (1~${MAX_RESULTS})`,
              }
            : c.name === 'create_event'
              ? {
                  summary: '제목',
                  start: '시작 (YYYY-MM-DDTHH:mm, 한국 시간. 종일 일정은 YYYY-MM-DD)',
                  end: '종료 (같은 형식, 비우면 1시간 뒤 / 종일은 같은 날)',
                  description: '메모 (선택)',
                  location: '장소 (선택)',
                }
              : { query: '찾을 일정 제목 (다가오는 일정 중 정확히 1개일 때만 삭제)', date: '날짜 (선택, YYYY-MM-DD)', id: '일정 ID (선택)' },
      })),
    },
    available: (userId) => oauth.usable(userId, CALENDAR_SCOPES),
    async connect(ctx) {
      try {
        await oauth.accessToken(ctx.userId, scopesFor(ctx.grantedScopes))
        return { ok: true }
      } catch (err) {
        if (err instanceof GoogleAuthError) return { ok: false, error: err.message, code: err.code, authUrl: err.authUrl }
        throw err
      }
    },
    async execute(ctx, capability, args) {
      const h = handlers[capability]
      if (!h) return { ok: false, error: '지원하지 않는 기능입니다.', code: 'not_supported' }
      try {
        return await h(ctx, args)
      } catch (err) {
        if (err instanceof GoogleAuthError) return { ok: false, error: err.message, code: err.code, authUrl: err.authUrl }
        if (err instanceof CalendarError) {
          console.error(`[calendar] ${capability} ${err.status} ${err.message}`)
          // Quota: stop and tell the user. No automatic retry.
          if (err.status === 429 || /rateLimitExceeded|quotaExceeded|usageLimits/i.test(err.message))
            return { ok: false, error: 'Google Calendar 무료 사용 한도를 넘었습니다. 잠시 후 다시 시도하세요.', code: 'quota_exceeded' }
          if (err.status === 401) return { ok: false, error: 'Google 인증이 만료되었습니다. 다시 연결하세요.', code: 'auth_required' }
          if (err.status === 403) return { ok: false, error: 'Google Calendar 권한이 없거나 Calendar API가 활성화되지 않았습니다.', code: 'permission_denied' }
          if (err.status === 404 || err.status === 410) return { ok: false, error: '일정을 찾을 수 없습니다.', code: 'not_found' }
          return { ok: false, error: `Google Calendar 오류 (${err.status})`, code: 'failed' }
        }
        throw err
      }
    },
  }
}
