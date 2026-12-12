import { Router, type Request, type Response } from 'express'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Tool } from './actions.js'

/**
 * Reminders: "30분 뒤에 빨래 알려줘", "내일 9시에 회의 알려줘".
 * The task engine saves a reminder (add_reminder, approved like any change). The open JARVIS page asks
 * /api/reminders for what is due and shows a browser notification + speaks it, then marks it done.
 * So a reminder fires only while JARVIS is open; one that came due while it was closed shows on next open.
 * Stored in Supabase (006_reminders.sql) when the table exists, otherwise in server memory.
 */

export type ReminderStatus = 'pending' | 'done' | 'cancelled'
export type Reminder = { id: string; text: string; due_at: string; status: ReminderStatus; created_at: string }

export interface ReminderStore {
  persistent: boolean
  add(userId: string, text: string, dueAt: string): Promise<Reminder>
  /** Pending reminders, soonest first. */
  pending(userId: string, limit: number): Promise<Reminder[]>
  /** pending -> done/cancelled. null if it wasn't pending (already handled). */
  finish(userId: string, id: string, status: 'done' | 'cancelled'): Promise<Reminder | null>
}

const MAX_PENDING = 50
const MAX_AHEAD_MS = 366 * 24 * 3600_000
const KST = 9 * 3600_000
const DAYS = ['일', '월', '화', '수', '목', '금', '토']
const norm = (s: string) => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '')
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export function memoryReminderStore(): ReminderStore {
  const rows = new Map<string, Reminder & { user_id: string }>()
  return {
    persistent: false,
    async add(userId, text, dueAt) {
      const r = { id: crypto.randomUUID(), text, due_at: dueAt, status: 'pending' as const, created_at: new Date().toISOString(), user_id: userId }
      rows.set(r.id, r)
      if (rows.size > 2000) rows.delete(rows.keys().next().value!)
      const { user_id: _, ...out } = r
      return out
    },
    async pending(userId, limit) {
      return [...rows.values()]
        .filter((r) => r.user_id === userId && r.status === 'pending')
        .sort((a, b) => a.due_at.localeCompare(b.due_at))
        .slice(0, limit)
        .map(({ user_id: _, ...r }) => r)
    },
    async finish(userId, id, status) {
      const r = rows.get(id)
      if (!r || r.user_id !== userId || r.status !== 'pending') return null
      r.status = status
      const { user_id: _, ...out } = r
      return out
    },
  }
}

const COLS = 'id, text, due_at, status, created_at'
function check<T>(res: { data: T; error: unknown }): T {
  if (res.error) throw res.error
  return res.data
}

export function supabaseReminderStore(db: SupabaseClient): ReminderStore {
  return {
    persistent: true,
    async add(userId, text, dueAt) {
      return check(await db.from('reminders').insert({ user_id: userId, text, due_at: dueAt }).select(COLS).single()) as Reminder
    },
    async pending(userId, limit) {
      return (check(await db.from('reminders').select(COLS).eq('user_id', userId).eq('status', 'pending').order('due_at').limit(limit)) ?? []) as Reminder[]
    },
    async finish(userId, id, status) {
      const rows = check(await db.from('reminders').update({ status }).eq('id', id).eq('user_id', userId).eq('status', 'pending').select(COLS)) as Reminder[]
      return rows?.[0] ?? null
    },
  }
}

/** Uses the table when it exists; if it's missing, falls back to memory (and says so in `persistent`). */
export function fallbackReminderStore(primary: ReminderStore | null): ReminderStore {
  const mem = memoryReminderStore()
  let useMem = !primary
  const missing = (err: unknown) => {
    const e = err as { code?: string; message?: string }
    return e?.code === '42P01' || e?.code === 'PGRST205' || /reminders/.test(e?.message ?? '')
  }
  const pick = async <T>(fn: (s: ReminderStore) => Promise<T>): Promise<T> => {
    if (useMem || !primary) return fn(mem)
    try {
      return await fn(primary)
    } catch (err) {
      if (!missing(err)) throw err
      console.warn('[reminders] reminders 테이블이 없어 서버 메모리에 저장합니다 (006_reminders.sql 실행 필요).')
      useMem = true
      return fn(mem)
    }
  }
  return {
    get persistent() {
      return !useMem
    },
    add: (u, t, d) => pick((s) => s.add(u, t, d)),
    pending: (u, l) => pick((s) => s.pending(u, l)),
    finish: (u, i, st) => pick((s) => s.finish(u, i, st)),
  }
}

/** "12/12(토) 18:30" in Korean time. */
export function koreanWhen(iso: string): string {
  const k = new Date(Date.parse(iso) + KST)
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${DAYS[k.getUTCDay()]}) ${k.toISOString().slice(11, 16)}`
}

/**
 * When a reminder fires. in_minutes (relative, so the AI doesn't do clock math) or at: 'YYYY-MM-DDTHH:mm' in Korean time.
 * Must be in the future and within a year.
 */
export function parseDue(args: Record<string, unknown>, now: Date): { at: Date } | { error: string } {
  let at: Date | null = null
  // due_at: the absolute time a checked plan carries, so approving later keeps the time first planned.
  const iso = str(args.due_at, 40)
  if (iso && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(iso) && Number.isFinite(Date.parse(iso))) at = new Date(iso)
  else if (args.in_minutes !== undefined && args.in_minutes !== null && args.in_minutes !== '') {
    const n = Number(args.in_minutes)
    if (!Number.isFinite(n) || n < 1) return { error: '몇 분 뒤인지 1분 이상으로 알려 주세요.' }
    at = new Date(now.getTime() + Math.round(n) * 60_000)
  } else {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(str(args.at, 20))
    if (!m) return { error: '언제 알려 드릴지 시간을 알려 주세요.' }
    const [y, mo, d, h, mi] = m.slice(1).map(Number)
    const t = Date.UTC(y, mo - 1, d, h, mi) - KST
    const back = new Date(t + KST)
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59) return { error: `없는 날짜나 시간입니다: ${String(args.at)}` }
    at = new Date(t)
  }
  if (at.getTime() <= now.getTime()) return { error: `이미 지난 시간입니다 (${koreanWhen(at.toISOString())}).` }
  if (at.getTime() - now.getTime() > MAX_AHEAD_MS) return { error: '1년 안의 시간만 알림으로 등록할 수 있습니다.' }
  return { at }
}

/** Finds one pending reminder by its text. Ambiguous or missing is an error, never a guess. */
export function matchReminder(list: Reminder[], ref: string): { reminder: Reminder } | { error: string } {
  const r = norm(ref)
  if (!r) return { error: '어떤 알림인지 알려 주세요.' }
  const exact = list.filter((x) => norm(x.text) === r)
  const pool = exact.length ? exact : list.filter((x) => norm(x.text).includes(r) || r.includes(norm(x.text)))
  if (pool.length === 1) return { reminder: pool[0] }
  if (pool.length > 1) return { error: `'${ref}'에 해당하는 알림이 여러 개입니다: ${pool.slice(0, 5).map((x) => `${x.text}(${koreanWhen(x.due_at)})`).join(', ')}. 더 정확히 말해 주세요.` }
  return { error: `'${ref}' 알림을 찾을 수 없습니다.` }
}

/** Task-engine tools: add (change, approved), list (read), cancel (change, approved). */
export function reminderTools(store: ReminderStore, now: () => Date = () => new Date()): Tool[] {
  return [
    {
      name: 'add_reminder',
      label: '알림 등록',
      risk: 'write',
      spec: 'add_reminder {"text": "알릴 내용", "in_minutes": 몇 분 뒤 (상대 시간일 때), "at": "YYYY-MM-DDTHH:mm" (한국 시간, 정해진 시각일 때)} — 그 시간에 JARVIS 화면에서 알림과 음성으로 알려 줌. in_minutes와 at 중 하나만',
      async check(ctx, args) {
        const text = str(args.text, 200)
        if (!text) return { ok: false, error: '무엇을 알려 드릴지 알려 주세요.' }
        const due = parseDue(args, now())
        if ('error' in due) return { ok: false, error: due.error }
        const open = await store.pending(ctx.userId, MAX_PENDING)
        if (open.length >= MAX_PENDING) return { ok: false, error: `대기 중인 알림이 ${MAX_PENDING}개라 더 등록할 수 없습니다. 지난 알림을 정리해 주세요.` }
        const iso = due.at.toISOString()
        return { ok: true, args: { text, due_at: iso }, description: `알림 등록: ${koreanWhen(iso)} '${text}'`, note: 'JARVIS 화면이 열려 있을 때 알려 드립니다.' }
      },
      async run(ctx, args) {
        const r = await store.add(ctx.userId, String(args.text), String(args.due_at))
        return { summary: `${koreanWhen(r.due_at)}에 '${r.text}' 알려 드릴게요.`, changed: true, data: r }
      },
      async verify(ctx, args) {
        return (await store.pending(ctx.userId, MAX_PENDING)).some((r) => r.text === args.text && r.due_at === args.due_at)
      },
    },
    {
      name: 'list_reminders',
      label: '알림 목록 조회',
      risk: 'read',
      spec: 'list_reminders {} — 대기 중인 알림 목록',
      async check() {
        return { ok: true, args: {}, description: '대기 중인 알림 조회' }
      },
      async run(ctx) {
        const list = await store.pending(ctx.userId, MAX_PENDING)
        if (!list.length) return { summary: '대기 중인 알림이 없습니다.', changed: false, data: [] }
        return { summary: list.map((r) => `· ${koreanWhen(r.due_at)} ${r.text}`).join('\n'), changed: false, data: list }
      },
    },
    {
      name: 'cancel_reminder',
      label: '알림 취소',
      risk: 'write',
      spec: 'cancel_reminder {"text": "취소할 알림 내용"} — 대기 중인 알림 하나를 취소',
      async check(ctx, args) {
        const m = matchReminder(await store.pending(ctx.userId, MAX_PENDING), str(args.text, 200))
        if ('error' in m) return { ok: false, error: m.error }
        return { ok: true, args: { id: m.reminder.id, text: m.reminder.text }, description: `알림 취소: ${koreanWhen(m.reminder.due_at)} '${m.reminder.text}'` }
      },
      async run(ctx, args) {
        const r = await store.finish(ctx.userId, String(args.id), 'cancelled')
        if (!r) throw new Error('이미 울렸거나 취소된 알림입니다.')
        return { summary: `'${r.text}' 알림을 취소했습니다.`, changed: true }
      },
      async verify(ctx, args) {
        return !(await store.pending(ctx.userId, MAX_PENDING)).some((r) => r.id === args.id)
      },
    },
  ]
}

/**
 * /api/reminders (mounted after the /api access-token check, so res.locals.userId is set).
 * GET: pending reminders (the page fires the due ones). POST /:id/done: mark a fired reminder done.
 * POST /:id/cancel: cancel from the screen.
 */
export function remindersRouter(store: ReminderStore) {
  const router = Router()
  const isId = (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)
  const wrap = (fn: (req: Request, res: Response, userId: string) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      const body = await fn(req, res, res.locals.userId)
      if (!res.headersSent) res.json(body)
    } catch (err) {
      console.error('[reminders]', err)
      if (!res.headersSent) res.status(500).json({ error: '알림 처리 중 오류가 발생했습니다.' })
    }
  }
  router.get(
    '/reminders',
    wrap(async (_req, _res, userId) => ({ reminders: await store.pending(userId, MAX_PENDING), persistent: store.persistent })),
  )
  for (const action of ['done', 'cancel'] as const) {
    router.post(
      `/reminders/:id/${action}`,
      wrap(async (req, res, userId) => {
        if (!isId(req.params.id)) return void res.status(400).json({ error: '잘못된 요청입니다.' })
        const r = await store.finish(userId, String(req.params.id), action === 'done' ? 'done' : 'cancelled')
        if (!r) return void res.status(409).json({ error: '이미 처리된 알림입니다.' })
        return { reminder: r }
      }),
    )
  }
  return router
}
