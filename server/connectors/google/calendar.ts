import { parseCaps } from '../catalog.js'
import type { AppConnector, Args, Capability, ConnectorContext, ExecResult } from '../types.js'
import { parseLocal, shortText, TIME_ZONE, toZonedIso, zonedDate, zonedParts, zonedToMs, type LocalTime } from '../../time.js'
import { GoogleAuthError, type GoogleOAuth } from './oauth.js'

/**
 * Google Calendar connector (real, official Calendar API v3, free quota). Primary calendar only.
 * Least privilege, per JARVIS permission:
 *   read      -> calendar.events.readonly (list events)
 *   write     -> calendar.events          (create events)
 *   dangerous -> calendar.events          (delete events; always needs the user's approval with the screen button)
 * Times are read in APP_TIME_ZONE (default Asia/Seoul). JARVIS never invites guests and never emails anyone
 * (sendUpdates=none), and only deletes events the user organized.
 */
const API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
export const CALENDAR_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/calendar.events.readonly',
  write: 'https://www.googleapis.com/auth/calendar.events',
  dangerous: 'https://www.googleapis.com/auth/calendar.events',
}
const MAX_RESULTS = 20
const DEFAULT_DAYS = 7
const MAX_RANGE_DAYS = 62
const DAY_MS = 24 * 60 * 60 * 1000

type GTime = { date?: string; dateTime?: string; timeZone?: string }
type GEvent = {
  id: string
  status?: string
  summary?: string
  location?: string
  description?: string
  htmlLink?: string
  start?: GTime
  end?: GTime
  organizer?: { self?: boolean; email?: string }
  attendees?: unknown[]
}
export type EventView = { id: string; title: string; start: string; end: string; allDay: boolean; when: string; location?: string }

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
const dateOf = (t: LocalTime) => `${t.year}-${pad(t.month)}-${pad(t.day)}`
const msOf = (t: LocalTime) => zonedToMs(t.year, t.month, t.day, t.hour ?? 0, t.minute ?? 0)
/** Next calendar day of an all-day date (Google's all-day end date is exclusive). */
function nextDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/** Start instant of a Google time (all-day dates are midnight in APP_TIME_ZONE). */
function startMs(t: GTime | undefined): number {
  if (t?.dateTime) return Date.parse(t.dateTime)
  const l = t?.date ? parseLocal(t.date) : null
  return l ? msOf(l) : NaN
}

export function eventView(e: GEvent): EventView {
  const allDay = Boolean(e.start?.date && !e.start?.dateTime)
  const s = startMs(e.start)
  const endMs = startMs(e.end)
  // A one-day all-day event ends at the next midnight; show just the day.
  const multiDay = allDay ? endMs - s > DAY_MS : !Number.isNaN(endMs) && zonedDate(s) !== zonedDate(endMs)
  const hasEnd = !Number.isNaN(endMs) && endMs > s
  const endText = !hasEnd ? '' : allDay ? shortText(endMs - DAY_MS, true).replace(' 종일', '') : shortText(endMs).split(' ')[1]
  const when = Number.isNaN(s)
    ? '(시간 정보 없음)'
    : allDay
      ? `${shortText(s, true)}${hasEnd && multiDay ? ` ~ ${endText}` : ''}`
      : `${shortText(s)}${!hasEnd ? '' : multiDay ? ` ~ ${shortText(endMs)}` : `~${endText}`}`
  return {
    id: e.id,
    title: e.summary?.trim() || '(제목 없음)',
    start: e.start?.dateTime ?? e.start?.date ?? '',
    end: e.end?.dateTime ?? e.end?.date ?? '',
    allDay,
    when,
    ...(e.location ? { location: e.location } : {}),
  }
}

/**
 * Range for listing: from/to are "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" in APP_TIME_ZONE.
 * Defaults: from = today 00:00, to = from + 7 days. A date-only `to` includes that whole day.
 */
export function listRange(args: Args, now = Date.now()): { ok: true; min: number; max: number } | { ok: false; error: string } {
  const fromText = str(args.from, 30)
  const toText = str(args.to, 30)
  const from = fromText ? parseLocal(fromText) : null
  const to = toText ? parseLocal(toText) : null
  if (fromText && !from) return { ok: false, error: `시작 날짜 형식이 올바르지 않습니다: ${fromText} (예: 2026-12-13)` }
  if (toText && !to) return { ok: false, error: `끝 날짜 형식이 올바르지 않습니다: ${toText} (예: 2026-12-14)` }
  const today = zonedParts(now)
  const min = from ? msOf(from) : zonedToMs(today.year, today.month, today.day)
  let max = to ? (to.hour === undefined ? msOf(to) + DAY_MS : msOf(to)) : min + DEFAULT_DAYS * DAY_MS
  if (!(max > min)) return { ok: false, error: '끝 시간이 시작 시간보다 앞입니다.' }
  if (max - min > MAX_RANGE_DAYS * DAY_MS) max = min + MAX_RANGE_DAYS * DAY_MS
  return { ok: true, min, max }
}

/** Google event body for create_event. Times without an hour make an all-day event. */
export function eventBody(args: Args): { ok: true; body: Record<string, unknown>; text: string } | { ok: false; error: string } {
  const title = str(args.title, 200)
  const startText = str(args.start, 30)
  const endText = str(args.end, 30)
  if (!title) return { ok: false, error: '일정 제목이 필요합니다.' }
  const start = parseLocal(startText)
  if (!start) return { ok: false, error: `시작 시간 형식이 올바르지 않습니다: ${startText || '(없음)'} (예: 2026-12-13T15:00)` }
  const end = endText ? parseLocal(endText) : null
  if (endText && !end) return { ok: false, error: `끝 시간 형식이 올바르지 않습니다: ${endText} (예: 2026-12-13T16:00)` }
  const location = str(args.location, 300)
  const description = typeof args.description === 'string' ? args.description.slice(0, 4000) : ''
  const extra = { ...(location ? { location } : {}), ...(description.trim() ? { description } : {}) }

  if (start.hour === undefined) {
    if (end && end.hour !== undefined) return { ok: false, error: '종일 일정의 끝은 날짜로만 적어 주세요.' }
    const endDate = nextDate(end ? dateOf(end) : dateOf(start))
    if (endDate <= dateOf(start)) return { ok: false, error: '끝 날짜가 시작 날짜보다 앞입니다.' }
    const s = msOf(start)
    const last = end ? msOf(end) : s
    return { ok: true, body: { summary: title, start: { date: dateOf(start) }, end: { date: endDate }, ...extra }, text: `${shortText(s, true)}${end && last !== s ? ` ~ ${shortText(last, true).replace(' 종일', '')}` : ''}` }
  }
  const s = msOf(start)
  const e = end ? (end.hour === undefined ? NaN : msOf(end)) : s + 60 * 60 * 1000
  if (Number.isNaN(e)) return { ok: false, error: '끝 시간도 시각까지 적어 주세요 (예: 2026-12-13T16:00).' }
  if (!(e > s)) return { ok: false, error: '끝 시간이 시작 시간보다 앞이거나 같습니다.' }
  return {
    ok: true,
    body: { summary: title, start: { dateTime: toZonedIso(s), timeZone: TIME_ZONE }, end: { dateTime: toZonedIso(e), timeZone: TIME_ZONE }, ...extra },
    text: eventView({ id: '', start: { dateTime: toZonedIso(s) }, end: { dateTime: toZonedIso(e) } }).when,
  }
}

export function calendarConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch, now: () => number = Date.now): AppConnector {
  const scopesFor = (granted: Iterable<string>) => {
    const s = [...new Set([...granted].map((x) => CALENDAR_SCOPES[x]).filter(Boolean))]
    return s.length ? s : [CALENDAR_SCOPES.read]
  }

  async function call<T>(ctx: ConnectorContext, scope: string, path: string, init: RequestInit = {}): Promise<T | null> {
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
    if (res.status === 204) return null
    const text = await res.text()
    return (text ? JSON.parse(text) : null) as T | null
  }

  async function fetchEvents(ctx: ConnectorContext, scope: string, min: number, max: number, query: string, limit: number): Promise<GEvent[]> {
    const q = new URLSearchParams({ timeMin: toZonedIso(min), timeMax: toZonedIso(max), singleEvents: 'true', orderBy: 'startTime', maxResults: String(limit), timeZone: TIME_ZONE })
    if (query) q.set('q', query)
    const out = await call<{ items?: GEvent[] }>(ctx, scope, `?${q}`)
    return (out?.items ?? []).filter((e) => e.status !== 'cancelled')
  }

  async function list(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const range = listRange(args, now())
    if (!range.ok) return { ok: false, error: range.error, code: 'invalid_args' }
    const query = str(args.query, 200)
    const max = Math.min(Math.max(Number(args.max) || 10, 1), MAX_RESULTS)
    const events = (await fetchEvents(ctx, 'read', range.min, range.max, query, max)).map(eventView)
    const span = `${shortText(range.min, true).replace(' 종일', '')}~${shortText(range.max - 1, true).replace(' 종일', '')}`
    const head = `${span} 일정${query ? ` ('${query}')` : ''}`
    return { ok: true, summary: events.length ? `${head} ${events.length}개` : `${head}: 없음`, data: events }
  }

  async function create(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const b = eventBody(args)
    if (!b.ok) return { ok: false, error: b.error, code: 'invalid_args' }
    const e = await call<GEvent>(ctx, 'write', '?sendUpdates=none', { method: 'POST', body: JSON.stringify(b.body) })
    if (!e?.id) return { ok: false, error: '일정이 만들어졌는지 확인하지 못했습니다. 캘린더를 확인해 주세요.', code: 'failed' }
    // Re-read the event so the report says what Google actually saved.
    const saved = await call<GEvent>(ctx, 'write', `/${encodeURIComponent(e.id)}`)
    if (!saved?.id) return { ok: false, error: '일정 저장을 확인하지 못했습니다. 캘린더를 확인해 주세요.', code: 'failed' }
    const v = eventView(saved)
    return { ok: true, summary: `일정 등록 완료: ${v.title} (${v.when}) (저장 확인됨)`, data: { event: v } }
  }

  async function remove(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const query = str(args.query, 200)
    const dateText = str(args.date, 30)
    const date = dateText ? parseLocal(dateText) : null
    if (!query) return { ok: false, error: '지울 일정의 제목(일부)이 필요합니다.', code: 'invalid_args' }
    if (!date) return { ok: false, error: '지울 일정의 날짜가 필요합니다 (예: 2026-12-13).', code: 'invalid_args' }
    const min = zonedToMs(date.year, date.month, date.day)
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const found = (await fetchEvents(ctx, 'dangerous', min, min + DAY_MS, '', 50)).filter((e) => {
      const title = (e.summary ?? '').toLowerCase()
      return words.every((w) => title.includes(w))
    })
    if (!found.length) return { ok: false, error: `${dateText}에 '${query}' 일정이 없습니다. 아무것도 지우지 않았습니다.`, code: 'not_found' }
    if (found.length > 1)
      return {
        ok: false,
        error: `${dateText}에 '${query}'에 맞는 일정이 ${found.length}개라 지우지 않았습니다. 제목을 더 정확히 말씀해 주세요: ${found.map((e) => eventView(e)).map((v) => `${v.title}(${v.when})`).join(', ')}`,
        code: 'invalid_args',
      }
    const target = found[0]
    if (target.organizer && target.organizer.self === false)
      return { ok: false, error: `'${target.summary ?? ''}'은(는) 다른 사람이 만든 일정이라 JARVIS가 지우지 않습니다. 캘린더에서 직접 거절하거나 지워 주세요.`, code: 'permission_denied' }
    const v = eventView(target)
    await call(ctx, 'dangerous', `/${encodeURIComponent(target.id)}?sendUpdates=none`, { method: 'DELETE' })
    return { ok: true, summary: `일정 삭제 완료: ${v.title} (${v.when})`, data: { deleted: v } }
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
      keywords: ['구글캘린더', '캘린더', 'calendar', '일정', '스케줄', '약속', '회의', '미팅'],
      description: 'Google Calendar 공식 API (기본 캘린더). 등록은 승인 후, 삭제는 화면 버튼 승인 후 실행합니다. 참석자 초대나 알림 메일은 보내지 않습니다.',
      capabilities: parseCaps('list_events:r:일정 조회 create_event:w:일정 등록 delete_event:d:일정 삭제').map((c): Capability => ({
        ...c,
        args:
          c.name === 'list_events'
            ? { from: '시작 날짜 (YYYY-MM-DD 또는 YYYY-MM-DDTHH:mm, 생략하면 오늘)', to: '끝 날짜 (YYYY-MM-DD, 그날 포함, 생략하면 7일)', query: '제목 검색어 (선택)', max: `최대 개수 (1~${MAX_RESULTS})` }
            : c.name === 'create_event'
              ? { title: '일정 제목', start: '시작 (YYYY-MM-DDTHH:mm, 시각이 없으면 종일 일정)', end: '끝 (YYYY-MM-DDTHH:mm, 생략하면 1시간)', location: '장소 (선택)', description: '메모 (선택)' }
              : { query: '지울 일정 제목 (일부)', date: '날짜 (YYYY-MM-DD)' },
      })),
    },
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
          if (err.status === 429 || /rateLimitExceeded|quotaExceeded/i.test(err.message)) return { ok: false, error: 'Google Calendar 무료 사용 한도를 넘었습니다. 잠시 후 다시 시도하세요.', code: 'quota_exceeded' }
          if (err.status === 401) return { ok: false, error: 'Google 인증이 만료되었습니다. 다시 연결하세요.', code: 'auth_required' }
          if (err.status === 403) return { ok: false, error: '캘린더 권한이 없거나 Google Calendar API가 활성화되지 않았습니다.', code: 'permission_denied' }
          if (err.status === 404 || err.status === 410) return { ok: false, error: '일정을 찾을 수 없습니다.', code: 'not_found' }
          return { ok: false, error: `Google Calendar 오류 (${err.status})`, code: 'failed' }
        }
        throw err
      }
    },
  }
}
