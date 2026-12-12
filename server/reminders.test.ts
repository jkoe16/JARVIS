/** Reminders tests. MOCK ONLY: memory stores and a fake planner; nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { createActions, memoryRunStore } from './actions.js'
import { fallbackReminderStore, koreanWhen, memoryReminderStore, parseDue, reminderTools, remindersRouter, type ReminderStore } from './reminders.js'

const U = 'user-a'
const NOW = new Date('2026-12-07T01:00:00Z') // Monday 10:00 in Seoul

test('알림 시간: 몇 분 뒤, 한국 시각, 지난 시간·없는 날짜·1년 넘게 거부', () => {
  const rel = parseDue({ in_minutes: 30 }, NOW)
  assert.ok('at' in rel && rel.at.toISOString() === '2026-12-07T01:30:00.000Z')
  const abs = parseDue({ at: '2026-12-08T09:00' }, NOW)
  assert.ok('at' in abs && abs.at.toISOString() === '2026-12-08T00:00:00.000Z') // 09:00 KST
  assert.equal(koreanWhen('2026-12-08T00:00:00.000Z'), '12/8(화) 09:00')
  assert.ok('error' in parseDue({ at: '2026-12-07T09:00' }, NOW)) // earlier today
  assert.ok('error' in parseDue({ at: '2026-02-30T09:00' }, NOW))
  assert.ok('error' in parseDue({ at: '2026-12-08T24:00' }, NOW))
  assert.ok('error' in parseDue({ in_minutes: 0 }, NOW))
  assert.ok('error' in parseDue({ in_minutes: 'x' }, NOW))
  assert.ok('error' in parseDue({ in_minutes: 60 * 24 * 400 }, NOW))
  assert.ok('error' in parseDue({}, NOW))
})

function engine(store: ReminderStore = memoryReminderStore()) {
  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store: null, // no Supabase: reminders still work
    runs: memoryRunStore(),
    now: () => NOW,
    extraTools: reminderTools(store, () => NOW),
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  return { actions, store, prompts, plan: (json: object) => void (next = JSON.stringify(json)) }
}

test('엔진: 알림 등록은 승인 후 저장, 목록 조회는 바로 실행', async () => {
  const e = engine()
  e.plan({ intent: 'action', goal: '빨래 알림', steps: [{ tool: 'add_reminder', args: { text: '빨래 꺼내기', in_minutes: 30 } }] })
  const out = await e.actions.plan(U, '30분 뒤에 빨래 꺼내라고 알려줘', '')
  assert.match(e.prompts[0], /add_reminder/)
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.match(out.run.steps[0].description, /12\/7\(월\) 10:30 '빨래 꺼내기'/)
  assert.equal((await e.store.pending(U, 10)).length, 0) // nothing saved before approval
  const done = await e.actions.approve(U, out.run.id)
  assert.equal(done.run?.status, 'succeeded')
  assert.match(done.run!.report, /저장 확인됨/)
  const saved = await e.store.pending(U, 10)
  assert.deepEqual(saved.map((r) => [r.text, r.due_at]), [['빨래 꺼내기', '2026-12-07T01:30:00.000Z']])

  e.plan({ intent: 'action', goal: '알림 목록', steps: [{ tool: 'list_reminders', args: {} }] })
  const list = await e.actions.plan(U, '알림 목록 보여줘', '')
  assert.ok(list.kind === 'run' && list.run.status === 'succeeded')
  assert.match(list.run.report, /12\/7\(월\) 10:30 빨래 꺼내기/)
})

test('엔진: 지난 시간이나 내용 없는 알림은 실행하지 않음', async () => {
  const e = engine()
  e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'add_reminder', args: { text: '회의', at: '2026-12-07T09:00' } }] })
  const past = await e.actions.plan(U, '9시에 회의 알려줘', '')
  assert.ok(past.kind === 'run' && past.run.status === 'rejected' && /이미 지난 시간/.test(past.run.report))
  e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'add_reminder', args: { in_minutes: 10 } }] })
  const empty = await e.actions.plan(U, '10분 뒤에 알려줘', '')
  assert.ok(empty.kind === 'run' && empty.run.status === 'rejected')
  assert.equal((await e.store.pending(U, 10)).length, 0)
})

test('엔진: 알림 취소는 하나만 맞을 때만, 승인 후 취소', async () => {
  const e = engine()
  await e.store.add(U, '빨래 꺼내기', '2026-12-07T01:30:00.000Z')
  await e.store.add(U, '회의 준비', '2026-12-08T00:00:00.000Z')
  await e.store.add(U, '회의 자료 출력', '2026-12-08T01:00:00.000Z')
  e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'cancel_reminder', args: { text: '회의' } }] })
  const vague = await e.actions.plan(U, '회의 알림 취소해줘', '')
  assert.ok(vague.kind === 'run' && vague.run.status === 'rejected' && /여러 개/.test(vague.run.report))
  e.plan({ intent: 'action', goal: 'x', steps: [{ tool: 'cancel_reminder', args: { text: '빨래' } }] })
  const one = await e.actions.plan(U, '빨래 알림 취소해줘', '')
  assert.ok(one.kind === 'run' && one.run.status === 'pending')
  assert.equal((await e.actions.approve(U, one.run.id)).run?.status, 'succeeded')
  assert.deepEqual((await e.store.pending(U, 10)).map((r) => r.text), ['회의 준비', '회의 자료 출력'])
})

test('저장소: 사용자별 분리, 한 번만 완료, 테이블이 없으면 메모리로', async () => {
  const s = memoryReminderStore()
  const r = await s.add(U, 'a', '2026-12-07T01:30:00.000Z')
  assert.equal((await s.pending('user-b', 10)).length, 0)
  assert.equal(await s.finish('user-b', r.id, 'done'), null)
  assert.equal((await s.finish(U, r.id, 'done'))?.status, 'done')
  assert.equal(await s.finish(U, r.id, 'done'), null) // already handled
  const broken: ReminderStore = {
    persistent: true,
    add: async () => Promise.reject({ code: 'PGRST205', message: "Could not find the table 'public.reminders'" }),
    pending: async () => Promise.reject({ code: 'PGRST205' }),
    finish: async () => Promise.reject({ code: 'PGRST205' }),
  }
  const f = fallbackReminderStore(broken)
  assert.equal(f.persistent, true)
  await f.add(U, 'b', '2026-12-07T01:30:00.000Z')
  assert.equal(f.persistent, false)
  assert.equal((await f.pending(U, 10)).length, 1)
})

test('API: 대기 목록, 완료 처리는 한 번만, 다른 사용자 것은 못 건드림', async () => {
  const store = memoryReminderStore()
  const r = await store.add(U, '빨래', '2026-12-07T01:30:00.000Z')
  const app = express()
  app.use((req, res, next) => {
    res.locals.userId = req.header('x-user') ?? U
    next()
  })
  app.use('/api', remindersRouter(store))
  const server = app.listen(0)
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
    const list = (await (await fetch(`${base}/reminders`)).json()) as { reminders: { text: string }[] }
    assert.deepEqual(list.reminders.map((x) => x.text), ['빨래'])
    assert.equal((await fetch(`${base}/reminders/${r.id}/done`, { method: 'POST', headers: { 'x-user': 'user-b' } })).status, 409)
    assert.equal((await fetch(`${base}/reminders/${r.id}/done`, { method: 'POST' })).status, 200)
    assert.equal((await fetch(`${base}/reminders/${r.id}/done`, { method: 'POST' })).status, 409)
    assert.equal((await fetch(`${base}/reminders/not-an-id/cancel`, { method: 'POST' })).status, 400)
    assert.equal(((await (await fetch(`${base}/reminders`)).json()) as { reminders: unknown[] }).reminders.length, 0)
  } finally {
    server.close()
  }
})
