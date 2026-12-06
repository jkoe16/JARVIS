/**
 * Gmail through the task execution engine (chat/voice commands). MOCK ONLY: a fake fetch stands in for Google
 * and a fake planner stands in for the AI; nothing is sent anywhere.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActions, memoryRunStore } from '../../actions.js'
import { ConnectorManager } from '../manager.js'
import { memoryTokenStore } from '../tokenStore.js'
import { gmailConnector } from './gmail.js'
import { GoogleOAuth } from './oauth.js'

const U = 'user-a'
const ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

function setup() {
  const calls: URL[] = []
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    calls.push(url)
    const json = (() => {
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const body = new URLSearchParams(String(init.body))
        return { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: body.get('code') }
      }
      const p = url.pathname.replace('/gmail/v1/users/me', '')
      if (p === '/messages') return { messages: [{ id: 'm1' }] }
      if (p === '/messages/m1' && url.searchParams.get('format') === 'metadata')
        return { id: 'm1', snippet: '안녕', labelIds: ['UNREAD'], payload: { headers: [{ name: 'From', value: '김팀장 <kim@x.com>' }, { name: 'Subject', value: '회의 안내' }] } }
      if (p === '/messages/m1') return { id: 'm1', payload: { headers: [{ name: 'Subject', value: '회의 안내' }], mimeType: 'text/plain', body: { data: b64('내일 2시 회의입니다') } } }
      if (p === '/drafts') return { id: 'd1', message: { id: 'm9' } }
      if (p === '/messages/send') return { id: 'm10' }
      return {}
    })()
    return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  const oauth = new GoogleOAuth(memoryTokenStore(), ENV, fetchFn)
  const manager = new ConnectorManager({ timeoutMs: 1000 })
  manager.register(gmailConnector(oauth, fetchFn))
  const prompts: string[] = []
  let next = '{}'
  const actions = createActions({
    store: null, // no Supabase: app tools still work
    runs: memoryRunStore(),
    connectors: manager,
    generateJson: async (_system, user) => {
      prompts.push(user)
      return next
    },
  })
  const plan = (json: object) => {
    next = JSON.stringify(json)
  }
  /** Connect Gmail with these JARVIS scopes, completing the (fake) Google login. */
  async function connect(scopes: string[]) {
    const r = await manager.connect(U, 'gmail', scopes)
    if (r.ok) return
    assert.equal(r.code, 'auth_required')
    const u = new URL(r.authUrl!)
    await oauth.handleCallback(u.searchParams.get('scope')!, u.searchParams.get('state')!)
    assert.equal((await manager.connect(U, 'gmail', scopes)).ok, true)
  }
  const sent = () => calls.filter((u) => u.pathname.endsWith('/messages/send')).length
  const drafts = () => calls.filter((u) => u.pathname.endsWith('/drafts')).length
  return { actions, plan, prompts, connect, sent, drafts }
}

test('연결 전: 플래너에 Gmail 도구 없음, 연결 안 된 앱으로 안내, 메일 발송 요청은 연결 안내', async () => {
  const s = setup()
  s.plan({ intent: 'unsupported', message: "Gmail이 연결되어 있지 않습니다. 상단 '앱' 버튼에서 연결하세요.", steps: [] })
  const out = await s.actions.plan(U, '안 읽은 메일 확인해줘', '')
  assert.equal(out.kind, 'run')
  assert.doesNotMatch(s.prompts[0], /gmail\.search_mail/)
  assert.match(s.prompts[0], /\[연결 안 된 앱\] Gmail/)
  const send = await s.actions.plan(U, 'a@b.com에 메일 보내줘', '')
  assert.ok(send.kind === 'run' && send.run.status === 'rejected' && /연결되어 있지 않습니다/.test(send.run.report))
  assert.equal(s.prompts.length, 1) // the send request never reached the planner
})

test('메일 확인: 조회는 승인 없이 바로 실행, 목록 표시', async () => {
  const s = setup()
  await s.connect(['read'])
  s.plan({ intent: 'action', goal: '안 읽은 메일', steps: [{ tool: 'gmail.search_mail', args: { query: 'is:unread', max: 5, bogus: 'x' } }] })
  const out = await s.actions.plan(U, '안 읽은 메일 확인해줘', '')
  assert.match(s.prompts[0], /gmail\.search_mail/)
  assert.ok(out.kind === 'run')
  assert.equal(out.run.status, 'succeeded')
  assert.equal(out.run.needs_approval, false)
  assert.deepEqual(out.run.steps[0].args, { query: 'is:unread', max: 5 }) // undeclared args dropped
  assert.match(out.run.report, /\[안읽음\] 김팀장 — 회의 안내/)
  assert.doesNotMatch(out.run.report, /저장 확인/)
})

test('메일 읽기: 검색어로 최신 1개를 읽음', async () => {
  const s = setup()
  await s.connect(['read'])
  s.plan({ intent: 'action', goal: '김팀장 메일', steps: [{ tool: 'gmail.read_mail', args: { query: 'from:김팀장' } }] })
  const out = await s.actions.plan(U, '김팀장 메일 읽어줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'succeeded')
  assert.match(out.run.report, /내일 2시 회의입니다/)
})

test('초안: 승인 전에는 API 호출 없음, 승인하면 1번만 작성', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  s.plan({ intent: 'action', goal: '초안', steps: [{ tool: 'gmail.draft_mail', args: { to: 'a@b.com', subject: '안내', body: '내용' } }] })
  const out = await s.actions.plan(U, 'a@b.com에 안내 초안 써줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.match(out.run.steps[0].description, /받는 사람 이메일: a@b\.com/)
  assert.equal(s.drafts(), 0)
  const ok = await s.actions.approve(U, out.run.id)
  assert.equal(ok.run?.status, 'succeeded')
  assert.equal(s.drafts(), 1)
  assert.equal((await s.actions.approve(U, out.run.id)).status, 409) // no double run
  assert.equal(s.drafts(), 1)
})

test('발송: 권한 없으면 거부, 권한 있으면 버튼 승인만 가능, 음성 승인 불가', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  const no = await s.actions.plan(U, 'a@b.com에 메일 보내줘', '')
  assert.ok(no.kind === 'run' && no.run.status === 'rejected' && /발송' 권한이 꺼져/.test(no.run.report))

  await s.connect(['read', 'write', 'dangerous'])
  s.plan({ intent: 'action', goal: '발송', steps: [{ tool: 'gmail.send_mail', args: { to: 'a@b.com', subject: '안내', body: '본문 전체' } }] })
  const out = await s.actions.plan(U, 'a@b.com에 안내 메일 보내줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'pending')
  assert.equal(out.run.steps[0].risk, 'dangerous')
  assert.match(out.run.steps[0].description, /본문: 본문 전체/)
  assert.equal(s.sent(), 0)
  assert.equal((await s.actions.approve(U, out.run.id, 'voice')).status, 403)
  assert.equal(s.sent(), 0)
  assert.equal((await s.actions.approve(U, out.run.id, 'button')).run?.status, 'succeeded')
  assert.equal(s.sent(), 1)
})

test('플래너가 권한 없는 기능을 계획하면 실행하지 않음', async () => {
  const s = setup()
  await s.connect(['read'])
  s.plan({ intent: 'action', goal: '초안', steps: [{ tool: 'gmail.draft_mail', args: { to: 'a@b.com', subject: 's', body: 'b' } }] })
  const out = await s.actions.plan(U, '초안 써줘', '')
  assert.ok(out.kind === 'run' && out.run.status === 'rejected')
  assert.match(out.run.report, /'작성' 권한이 꺼져/)
  assert.equal(s.drafts(), 0)
})
