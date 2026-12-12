import { useCallback, useEffect, useRef } from 'react'
import { authHeaders } from './chat'

/**
 * Reminders fire here, in the open page: the server keeps them (saved by the task engine after approval),
 * this hook checks what is due, shows a browser notification and lets the app speak it, then marks it done.
 * A reminder that came due while JARVIS was closed fires (as missed) the next time it opens.
 */
export type Reminder = { id: string; text: string; due_at: string; status: 'pending' | 'done' | 'cancelled'; created_at: string }

const FETCH_MS = 60_000
const TICK_MS = 10_000
const LATE_MS = 2 * 60_000

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...authHeaders() } })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error ?? `요청 실패 (${res.status})`)
  return data as T
}

export const remindersApi = {
  list: () => api<{ reminders: Reminder[]; persistent: boolean }>('/reminders'),
  done: (id: string) => api<{ reminder: Reminder }>(`/reminders/${id}/done`, { method: 'POST' }),
  cancel: (id: string) => api<{ reminder: Reminder }>(`/reminders/${id}/cancel`, { method: 'POST' }),
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토']
/** "12/12(토) 18:30" in Korean time. */
export function koreanWhen(iso: string): string {
  const k = new Date(Date.parse(iso) + 9 * 3600_000)
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${DAYS[k.getUTCDay()]}) ${k.toISOString().slice(11, 16)}`
}

/** Asks for notification permission once (call from a click, e.g. approving a reminder). */
export function askNotificationPermission() {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission().catch(() => {})
}

/** Browser notification if allowed; returns whether one was shown. */
export function notify(title: string, body: string, tag: string): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  try {
    new Notification(title, { body, tag })
    return true
  } catch {
    return false // some mobile browsers only allow notifications from a service worker
  }
}

/** Polls the server for reminders and calls onFire once per due reminder. Returns refresh() to check right away. */
export function useReminders(onFire: (r: Reminder, late: boolean) => void) {
  const listRef = useRef<Reminder[]>([])
  const firedRef = useRef(new Set<string>())
  const fireRef = useRef(onFire)
  fireRef.current = onFire

  const tick = useCallback(() => {
    const now = Date.now()
    for (const r of listRef.current) {
      const due = Date.parse(r.due_at)
      if (due > now || firedRef.current.has(r.id)) continue
      firedRef.current.add(r.id)
      fireRef.current(r, now - due > LATE_MS)
      // Marked done on the server so it fires once, also across tabs and devices that open later.
      void remindersApi.done(r.id).catch(() => {})
    }
    listRef.current = listRef.current.filter((r) => !firedRef.current.has(r.id))
  }, [])

  const refresh = useCallback(async () => {
    try {
      listRef.current = (await remindersApi.list()).reminders
      tick()
    } catch {
      // Not signed in yet or server asleep: try again on the next round.
    }
  }, [tick])

  useEffect(() => {
    void refresh()
    const f = window.setInterval(() => void refresh(), FETCH_MS)
    const t = window.setInterval(tick, TICK_MS)
    const onVisible = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(f)
      window.clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh, tick])

  return { refresh }
}
