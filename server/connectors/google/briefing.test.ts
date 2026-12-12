/**
 * "오늘 브리핑" through the task engine: today's events, unread mail and open tasks in one read-only run.
 * MOCK ONLY: a fake fetch stands in for Google, a fake store for Supabase and a fake planner for the AI.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore } from '../../actions.js'
import type { ProjectStore } from '../../projects.js'
import { ConnectorManager } from '../manager.js'
import { memoryTokenStore } from '../tokenStore.js'
import { calendarConnector } from './calendar.js'
import { gmailConnector } from './gmail.js'
import { GoogleOAuth } from './oauth.js'

const U = 'user-a'
const ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }
const NOW = new Date('2026-12-07T01:00:00Z') // Monday 10:00 in Seoul

const BRIEFING = {
  intent: 'action',
  goal: '오늘 브리핑',
  steps: [
    { tool: 'google-calendar.list_events', args: { from: '2026-12-07', to: '2026-12-07' } },
    { tool: 'gmail.search_mail', args: { query: 'is:unread newer_than:1d', max: 5 } },
    { tool: 'list_tasks', args: { project: '앱', status: 'open' } },
  ],
}

function setup(opts: { gmailDown?: boolean } = {}) {
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const reply = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init.body))
      return reply({ access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: body.get('code') }) // test passes scopes via code
    }
    if (url.pathname.startsWith('/calendar/v3/')) {
      return reply({ items: [{ id: 'ev1', summary: '팀 회의', start: { dateTime: '2026-12-07T14:00:00+09:00' }, end: { dateTime: '2026-12-07T15:00:00+09:00' } }] })
    }
    if (url.pathname.startsWith('/gmail/v1/')) {
      if (opts.gmailDown) return reply({ error: { message: 'backend error' } }, 500)
      const p = url.pathname.replace('/gmail/v1/users/me', '')
      if (p === '/messages') return reply({ messages: [{ id: 'm1' }] })
      if (p === '/messages/m1')
        return reply({ id: 'm1', snippet: '자료 보냅니다', labelIds: ['UNREAD'], payload: { headers: [{ name: 'From', value: '김팀장 <kim@x.com>' }, { name: 'Subject', value: '발표 자료' }] } })
    }
    return reply({}, 404)
  }) as unknown as typeof fetch
  const oauth = new GoogleOAuth(memoryTokenStore(), ENV, fetchFn)
  const manager = new ConnectorManager({ timeoutMs: 1000 })
  manager.register(calendarConnector(oauth, fetchFn, () => NOW))
  manager.register(gmailConnector(oauth, fetchFn))

  const added: string[] = []
  const project = { id: 'p1', name: '앱', status: 'active', summary: '', last_work: '', last_activity_at: '' }
  const tasks = [
    { id: 't1', project_id: 'p1', title: '로그인', status: 'doing', created_at: '', updated_at: '' },
    { id: 't2', project_id: 'p1', title: '결제', status: 'todo', created_at: '', updated_at: '' },
    { id: 't3', project_id: 'p1', title: '디자인', status: 'done', created_at: '', updated_at: '' },
  ]
  const store = {
    listProjects: async () => [project],
    listTasks: async () => tasks,
    addTask: async (_u: string, _p: string, title: string) => {
      added.push(title)
      return { id: 'new', project_id: 'p1', title, status: 'todo', created_at: '', updated_at: '' }
    },
  } as unknown as ProjectStore

  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store,
    runs: memoryRunStore(),
    connectors: manager,
    now: () => NOW,
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  async function connect(id: string) {
    const r = await manager.connect(U, id, ['read'])
    if (r.ok) return
    const u = new URL(r.authUrl!)
    await oauth.handleCallback(u.searchParams.get('scope')!, u.searchParams.get('state')!)
    assert.equal((await manager.connect(U, id, ['read'])).ok, true)
  }
  return { actions, prompts, connect, added, plan: (json: object) => void (next = JSON.stringify(json)) }
}

test('브리핑: 일정·안 읽은 메일·남은 작업을 승인 없이 한 번에 알려 줌', async () => {
  const s = setup()
  await s.connect('google-calendar')
  await s.connect('gmail')
  s.plan(BRIEFING)
  const out = await s.actions.plan(U, '오늘 브리핑', '앱')
  assert.match(s.prompts[0], /\[오늘\] 2026-12-07 \(월\) 10:00/)
  assert.match(s.prompts[0], /\[현재 프로젝트\] 앱/)
  assert.ok(out.kind === 'run')
  assert.equal(out.run.needs_approval, false)
  assert.equal(out.run.status, 'succeeded')
  assert.match(out.run.report, /팀 회의/)
  assert.match(out.run.report, /발표 자료/)
  assert.match(out.run.report, /\[진행 중\] 로그인/)
  assert.match(out.run.report, /\[할 일\] 결제/)
  assert.doesNotMatch(out.run.report, /디자인/) // done tasks are not "남은 작업"
  assert.match(out.run.steps[2].description, /남은 작업/)
})

test('브리핑: 메일이 실패해도 일정과 작업은 알려 줌', async () => {
  const s = setup({ gmailDown: true })
  await s.connect('google-calendar')
  await s.connect('gmail')
  s.plan(BRIEFING)
  const out = await s.actions.plan(U, '오늘 브리핑', '앱')
  assert.ok(out.kind === 'run')
  assert.equal(out.run.status, 'failed')
  assert.deepEqual(out.run.steps.map((x) => x.result?.status), ['succeeded', 'failed', 'succeeded'])
  assert.match(out.run.report, /3단계 중 2개 성공, 1개 실패/)
  assert.match(out.run.report, /팀 회의/)
  assert.match(out.run.report, /결제/)
})

test('브리핑: 계획 단계에서 한 조회가 막혀도 나머지 조회는 실행', async () => {
  const s = setup()
  await s.connect('google-calendar')
  s.plan({ ...BRIEFING, steps: [BRIEFING.steps[0], { tool: 'list_tasks', args: { project: '없는 프로젝트', status: 'open' } }] })
  const out = await s.actions.plan(U, '오늘 브리핑', '')
  assert.ok(out.kind === 'run')
  assert.deepEqual(out.run.steps.map((x) => x.result?.status), ['succeeded', 'failed'])
  assert.match(out.run.report, /팀 회의/)
})

test('앞 단계가 실패하면 뒤의 변경 작업은 여전히 실행하지 않음', async () => {
  const s = setup({ gmailDown: true })
  await s.connect('gmail')
  s.plan({ intent: 'action', goal: '메일 확인 후 작업 등록', steps: [BRIEFING.steps[1], { tool: 'add_task', args: { project: '앱', title: '답장하기' } }] })
  const out = await s.actions.plan(U, '안 읽은 메일 확인하고 답장하기 작업 추가해줘', '앱')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  const done = (await s.actions.approve(U, out.run.id)).run
  assert.deepEqual(done?.steps.map((x) => x.result?.status), ['failed', 'skipped'])
  assert.deepEqual(s.added, [])
})

test('변경 작업이 섞인 계획은 한 단계라도 막히면 아무것도 실행하지 않음', async () => {
  const s = setup()
  s.plan({ intent: 'action', goal: '작업', steps: [{ tool: 'list_tasks', args: { project: '없는 프로젝트' } }, { tool: 'add_task', args: { project: '앱', title: '답장하기' } }] })
  const out = await s.actions.plan(U, '작업 보여주고 답장하기 추가해줘', '앱')
  assert.ok(out.kind === 'run' && out.run.status === 'rejected')
  assert.deepEqual(s.added, [])
})
