/** Google Tasks tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { TASKS_SCOPES, tasksConnector } from './tasks.js'

const ITEMS = [{ id: 't1', title: '우유 사기', due: '2026-12-15T00:00:00.000Z' }, { id: 't2', title: '책 반납' }, { id: 't3', title: '책 주문' }]
function setup() {
  return googleSetup(tasksConnector, (url, init) => {
    if (url.pathname === '/tasks/v1/lists/@default/tasks') return { json: init.method === 'POST' ? { id: 't9' } : { items: ITEMS } }
    if (url.pathname === '/tasks/v1/lists/@default/tasks/t1' && init.method === 'PATCH') return { json: {} }
    return undefined
  })
}

test('Tasks: 남은 할 일을 기한과 함께 조회', async () => {
  const s = setup()
  assert.deepEqual(await s.connect(['read']), [TASKS_SCOPES.read])
  const r = await run(s.m, 'google-tasks', 'list_tasks')
  assert.equal((r as { summary: string }).summary, 'Google 할 일 3개\n· 우유 사기 (12/15까지)\n· 책 반납\n· 책 주문')
  assert.equal(s.apiCalls()[0].url.searchParams.get('showCompleted'), 'false')
})

test('Tasks: 추가할 때 기한은 날짜 형식만 허용', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  assert.equal((await run(s.m, 'google-tasks', 'add_task', { title: '청소', due: '내일' })).code, 'invalid_args')
  assert.equal((await run(s.m, 'google-tasks', 'add_task', { title: '청소', due: '2026-12-14' })).status, 'succeeded')
  assert.deepEqual(JSON.parse(s.apiCalls().at(-1)!.body), { title: '청소', due: '2026-12-14T00:00:00.000Z' })
})

test('Tasks: 완료는 맞는 할 일이 하나일 때만', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  assert.equal((await run(s.m, 'google-tasks', 'complete_task', { query: '책' })).code, 'invalid_args')
  assert.equal((await run(s.m, 'google-tasks', 'complete_task', { query: '없는 일' })).code, 'not_found')
  assert.ok(!s.apiCalls().some((c) => c.init.method === 'PATCH'))
  assert.equal((await run(s.m, 'google-tasks', 'complete_task', { query: '우유' })).status, 'succeeded')
  assert.deepEqual(JSON.parse(s.apiCalls().at(-1)!.body), { status: 'completed' })
})
