/**
 * Time helpers. The server runs in UTC (Render), but the user lives in one time zone (default Asia/Seoul),
 * so "today", "tomorrow 3pm" and calendar times are always read in APP_TIME_ZONE.
 */
export const TIME_ZONE = (process.env.APP_TIME_ZONE || 'Asia/Seoul').trim()

const WEEKDAYS_KO = ['일', '월', '화', '수', '목', '금', '토']

type Parts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(ms: number, tz = TIME_ZONE): Parts {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' })
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  }
}

/** Offset of the time zone from UTC at that instant, in minutes (Asia/Seoul: 540). */
export function offsetMinutes(ms: number, tz = TIME_ZONE): number {
  const p = zonedParts(ms, tz)
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000) / 60000)
}

/** The instant (ms) of a wall-clock time in the time zone. */
export function zonedToMs(year: number, month: number, day: number, hour = 0, minute = 0, tz = TIME_ZONE): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const first = guess - offsetMinutes(guess, tz) * 60000
  // Second pass settles times near a daylight-saving change.
  return guess - offsetMinutes(first, tz) * 60000
}

const pad = (n: number) => String(n).padStart(2, '0')

/** RFC 3339 with the zone's offset, e.g. 2026-12-13T15:00:00+09:00 (what Google Calendar wants). */
export function toZonedIso(ms: number, tz = TIME_ZONE): string {
  const p = zonedParts(ms, tz)
  const off = offsetMinutes(ms, tz)
  const sign = off < 0 ? '-' : '+'
  const a = Math.abs(off)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
}

/** YYYY-MM-DD of an instant in the time zone. */
export function zonedDate(ms: number, tz = TIME_ZONE): string {
  const p = zonedParts(ms, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`
}

/** "2026-12-12(토) 17:53" style text, plus the zone, for AI prompts. */
export function nowText(ms = Date.now(), tz = TIME_ZONE): string {
  const p = zonedParts(ms, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}(${WEEKDAYS_KO[p.weekday]}) ${pad(p.hour)}:${pad(p.minute)} (${tz})`
}

/** Short readable time for lists: "12/13(일) 15:00", or "12/13(일) 종일" for all-day events. */
export function shortText(ms: number, allDay = false, tz = TIME_ZONE): string {
  const p = zonedParts(ms, tz)
  return `${p.month}/${p.day}(${WEEKDAYS_KO[p.weekday]}) ${allDay ? '종일' : `${pad(p.hour)}:${pad(p.minute)}`}`
}

export type LocalTime = { year: number; month: number; day: number; hour?: number; minute?: number }

/** Parses "2026-12-13", "2026-12-13T15:00", "2026-12-13 15:00" (wall clock in the zone). null if invalid. */
export function parseLocal(text: string): LocalTime | null {
  const m = text.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2}))?(?::\d{2})?$/)
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const d = new Date(Date.UTC(year, month - 1, day))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null
  if (m[4] === undefined) return { year, month, day }
  const hour = Number(m[4])
  const minute = Number(m[5])
  if (hour > 23 || minute > 59) return null
  return { year, month, day, hour, minute }
}
