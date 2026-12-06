/**
 * Gmail + Google OAuth tests. MOCK ONLY: a fake fetch stands in for Google; nothing is sent anywhere.
 * Real Gmail testing needs the user's Google login (see docs/connectors-google.md).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConnectorManager } from '../manager.js'
import { decrypt, encrypt, memoryTokenStore } from '../tokenStore.js'
import { buildRaw, gmailConnector, GMAIL_SCOPES } from './gmail.js'
import { GoogleOAuth } from './oauth.js'

const U = 'user-a'
const ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

type Handler = (url: URL, init: RequestInit) => { status?: number; json?: unknown }
function fakeFetch(handler: Handler) {
  const calls: { url: URL; init: RequestInit }[] = []
  const fn = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    calls.push({ url, init })
    const r = handler(url, init)
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } })
  }
  return { fn: fn as unknown as typeof fetch, calls }
}

const googleApi: Handler = (url, init) => {
  if (url.href === 'https://oauth2.googleapis.com/token') {
    const body = new URLSearchParams(String(init.body))
    if (body.get('grant_type') === 'refresh_token')
      return body.get('refresh_token') === 'dead' ? { status: 400, json: { error: 'invalid_grant' } } : { json: { access_token: 'at2', expires_in: 3600 } }
    assert.equal(body.get('code_verifier')?.length, 64)
    return { json: { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: body.get('code') } } // test passes scopes via code
  }
  assert.match(String((init.headers as Record<string, string>).Authorization), /^Bearer at/)
  const p = url.pathname.replace('/gmail/v1/users/me', '')
  if (p === '/messages' && url.searchParams.get('q') === 'quota') return { status: 429, json: {} }
  if (p === '/messages') return { json: { messages: [{ id: 'm1' }] } }
  if (p === '/messages/m1' && url.searchParams.get('format') === 'metadata')
    return { json: { id: 'm1', threadId: 't', snippet: '안녕', labelIds: ['UNREAD'], payload: { headers: [{ name: 'From', value: 'a@b.com' }, { name: 'Subject', value: '회의' }] } } }
  if (p === '/messages/m1')
    return { json: { id: 'm1', threadId: 't', payload: { headers: [{ name: 'Subject', value: '회의' }], mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64('본문입니다') } }] } } }
  if (p === '/drafts' || p === '/messages/send') return { json: { id: 'd1', message: { id: 'm9' } } }
  return { status: 404, json: {} }
}

async function login(oauth: GoogleOAuth, authUrl: string) {
  const u = new URL(authUrl)
  // The fake token endpoint echoes `code` as the granted scope list.
  return oauth.handleCallback(u.searchParams.get('scope')!, u.searchParams.get('state')!)
}

function setup() {
  const api = fakeFetch(googleApi)
  const oauth = new GoogleOAuth(memoryTokenStore(), ENV, api.fn)
  const m = new ConnectorManager({ timeoutMs: 1000 })
  m.register(gmailConnector(oauth, api.fn))
  return { api, oauth, m }
}

test('환경변수 없으면 not_configured', async () => {
  const oauth = new GoogleOAuth(memoryTokenStore(), { clientId: '', clientSecret: '', redirectUri: '' })
  const m = new ConnectorManager()
  m.register(gmailConnector(oauth))
  const r = await m.connect(U, 'gmail')
  assert.equal(!r.ok && r.code, 'not_configured')
})

test('OAuth: 로그인 URL (최소 권한, PKCE, state), 콜백, 연결', async () => {
  const { oauth, m } = setup()
  const r = await m.connect(U, 'gmail')
  assert.equal(!r.ok && r.code, 'auth_required')
  const url = new URL((!r.ok && r.authUrl) || '')
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('scope'), GMAIL_SCOPES.read) // read only by default
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(m.get(U, 'gmail')?.state, 'disconnected')

  await assert.rejects(oauth.handleCallback('x', 'wrong-state'), /state_invalid/)
  const done = await login(oauth, url.href)
  assert.equal(done.userId, U)
  await assert.rejects(login(oauth, url.href), /state_invalid/) // single use
  assert.ok((await m.connect(U, 'gmail')).ok)
  assert.equal(m.get(U, 'gmail')?.state, 'connected')
})

test('메일 검색·읽기 (모의 API)', async () => {
  const { oauth, m, api } = setup()
  const r = await m.connect(U, 'gmail')
  await login(oauth, (!r.ok && r.authUrl) || '')
  await m.connect(U, 'gmail')

  const s = await m.execute(U, { connector: 'gmail', capability: 'search_mail', args: { query: 'is:unread', max: 5 } })
  assert.equal(s.status, 'done')
  const res = s.status === 'done' ? s.results[0] : null
  assert.equal(res?.status, 'succeeded')
  assert.deepEqual(res?.data, [{ id: 'm1', from: 'a@b.com', subject: '회의', date: '', snippet: '안녕', unread: true }])
  assert.equal(api.calls.find((c) => c.url.pathname.endsWith('/messages'))?.url.searchParams.get('q'), 'is:unread')

  const rd = await m.execute(U, { connector: 'gmail', capability: 'read_mail', args: { id: 'm1' } })
  assert.equal(rd.status === 'done' && (rd.results[0].data as { body: string }).body, '본문입니다')
  const bad = await m.execute(U, { connector: 'gmail', capability: 'read_mail', args: { id: '../x' } })
  assert.equal(bad.status === 'done' && bad.results[0].code, 'invalid_args')

  const q = await m.execute(U, { connector: 'gmail', capability: 'search_mail', args: { query: 'quota' } })
  assert.equal(q.status === 'done' && q.results[0].code, 'quota_exceeded')
})

test('초안 작성: write 권한 추가 시 compose 범위만 추가 로그인 요청', async () => {
  const { oauth, m, api } = setup()
  const r = await m.connect(U, 'gmail')
  await login(oauth, (!r.ok && r.authUrl) || '')
  await m.connect(U, 'gmail')
  m.setPermissions(U, 'gmail', { grant: ['write'] })

  const need = await m.execute(U, { connector: 'gmail', capability: 'draft_mail', args: { to: 'x@y.com', subject: '제목', body: '내용' } })
  const res = need.status === 'done' ? need.results[0] : null
  assert.equal(res?.code, 'auth_required')
  const scopes = new URL(res?.authUrl ?? '').searchParams.get('scope')?.split(' ')
  assert.deepEqual(scopes?.sort(), [GMAIL_SCOPES.read, GMAIL_SCOPES.write].sort()) // no send scope
  await login(oauth, res!.authUrl!)

  const d = await m.execute(U, { connector: 'gmail', capability: 'draft_mail', args: { to: 'x@y.com', subject: '제목', body: '내용' } })
  assert.equal(d.status === 'done' && d.results[0].status, 'succeeded')
  const sent = JSON.parse(String(api.calls.find((c) => c.url.pathname.endsWith('/drafts'))?.init.body))
  const raw = Buffer.from(sent.message.raw, 'base64url').toString('utf8')
  assert.match(raw, /^To: x@y\.com\r\n/)
  assert.match(raw, /Subject: =\?UTF-8\?B\?/)

  const inj = await m.execute(U, { connector: 'gmail', capability: 'draft_mail', args: { to: 'x@y.com\r\nBcc: z@z.com', subject: 's' } })
  assert.equal(inj.status === 'done' && inj.results[0].code, 'invalid_args')
  const noTo = await m.execute(U, { connector: 'gmail', capability: 'draft_mail', args: { to: 'nope', subject: 's' } })
  assert.equal(noTo.status === 'done' && noTo.results[0].code, 'invalid_args')
})

test('메일 발송은 승인 전 API 호출 없음', async () => {
  const { oauth, m, api } = setup()
  const r = await m.connect(U, 'gmail', ['read', 'dangerous'])
  await login(oauth, (!r.ok && r.authUrl) || '')
  assert.ok((await m.connect(U, 'gmail', ['read', 'dangerous'])).ok)
  const p = await m.execute(U, { connector: 'gmail', capability: 'send_mail', args: { to: 'x@y.com', subject: 's', body: 'b' } })
  assert.equal(p.status, 'needs_approval')
  assert.equal(api.calls.some((c) => c.url.pathname.endsWith('/send')), false)
  if (p.status === 'needs_approval') {
    const done = await m.approve(U, p.callId)
    assert.equal(done.status === 'done' && done.ok, true)
  }
  assert.equal(api.calls.filter((c) => c.url.pathname.endsWith('/send')).length, 1)
})

test('토큰 갱신과 만료(invalid_grant)', async () => {
  const api = fakeFetch(googleApi)
  const store = memoryTokenStore()
  const oauth = new GoogleOAuth(store, ENV, api.fn)
  await store.set(U, 'google', { accessToken: 'old', refreshToken: 'rt1', expiresAt: Date.now() - 1, scopes: [GMAIL_SCOPES.read] })
  assert.equal(await oauth.accessToken(U, [GMAIL_SCOPES.read]), 'at2')
  await store.set(U, 'google', { accessToken: 'old', refreshToken: 'dead', expiresAt: Date.now() - 1, scopes: [GMAIL_SCOPES.read] })
  await assert.rejects(oauth.accessToken(U, [GMAIL_SCOPES.read]), (e: Error & { code?: string }) => e.code === 'auth_required')
  assert.equal(await store.get(U, 'google'), null)
})

test('토큰 암호화', () => {
  const box = encrypt('k'.repeat(32), '{"a":1}')
  assert.equal(decrypt('k'.repeat(32), box), '{"a":1}')
  assert.throws(() => decrypt('other-key-xxxxxxxx', box))
  assert.doesNotMatch(box, /"a"/)
})

test('buildRaw: 한글 제목·본문 인코딩', () => {
  const raw = Buffer.from(buildRaw('a@b.com', '안녕', '본문'), 'base64url').toString('utf8')
  const [head, body] = raw.split('\r\n\r\n')
  assert.match(head, /Subject: =\?UTF-8\?B\?7JWI64WV\?=/)
  assert.equal(Buffer.from(body, 'base64').toString('utf8'), '본문')
})
