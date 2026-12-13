/** Apps connect themselves from what the server already has (API keys, one Google login). MOCK ONLY: no real service is called. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express from 'express'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAutoConnect } from './auto.js'
import { CALENDAR_SCOPES, calendarConnector } from './google/calendar.js'
import { GMAIL_SCOPES, gmailConnector } from './google/gmail.js'
import { GoogleOAuth } from './google/oauth.js'
import { tasksConnector } from './google/tasks.js'
import { ConnectorManager } from './manager.js'
import { createConnectors } from './router.js'
import { tavilyConnector } from './search/tavily.js'
import { memoryTokenStore, supabaseTokenStore, tokenSecret, type TokenStore } from './tokenStore.js'

const U = 'user-a'
const GOOGLE_ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }

/** A freshly started server: connection state is empty, only `store` survived. */
function start(store: TokenStore, key = 'k', blockLogins = false) {
  const oauth = new GoogleOAuth(store, GOOGLE_ENV)
  const m = new ConnectorManager()
  for (const c of [gmailConnector(oauth), calendarConnector(oauth), tasksConnector(oauth), tavilyConnector(fetch, { TAVILY_API_KEY: key })]) m.register(c)
  const auto = createAutoConnect(m, store, { blockLogins })
  return { m, auto, scopes: (id: string) => m.get(U, id)!.grantedScopes.sort() }
}
const login = (store: TokenStore, scopes: string[]) => store.set(U, 'google', { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000, scopes })

test('API 키가 서버에 있으면 저절로 연결, 없으면 연결 안 됨', async () => {
  const on = start(memoryTokenStore())
  await on.auto.sync(U)
  assert.equal(on.m.get(U, 'web-search')!.state, 'connected')
  const off = start(memoryTokenStore(), '')
  await off.auto.sync(U)
  assert.equal(off.m.get(U, 'web-search')!.state, 'disconnected')
})

test('Google에서 허용한 권한만큼만 앱이 켜진다', async () => {
  const store = memoryTokenStore()
  await login(store, [GMAIL_SCOPES.read, ...new Set(Object.values(CALENDAR_SCOPES))])
  const s = start(store)
  await s.auto.sync(U)
  assert.deepEqual(s.scopes('gmail'), ['read'])
  assert.deepEqual(s.scopes('google-calendar'), ['dangerous', 'read', 'write'])
  assert.equal(s.m.get(U, 'google-tasks')!.state, 'disconnected')
})

test('끈 앱과 끈 권한은 서버가 다시 시작해도 꺼져 있고, 다시 켜면 켜진다', async () => {
  const store = memoryTokenStore()
  await login(store, [...Object.values(GMAIL_SCOPES), ...Object.values(CALENDAR_SCOPES)])
  const first = start(store)
  await first.auto.sync(U)
  await first.auto.turnOff(U, 'google-calendar')
  await first.auto.choose(U, 'gmail', ['read', 'write'])

  const second = start(store)
  await second.auto.sync(U)
  assert.equal(second.m.get(U, 'google-calendar')!.state, 'disconnected')
  assert.deepEqual(second.scopes('gmail'), ['read', 'write'])

  await second.auto.choose(U, 'google-calendar', ['read'])
  await second.auto.sync(U)
  assert.deepEqual(second.scopes('google-calendar'), ['read'])
})

test('Google 로그인이 없어지면 Google 앱만 꺼진다', async () => {
  const store = memoryTokenStore()
  await login(store, Object.values(GMAIL_SCOPES))
  const s = start(store)
  await s.auto.sync(U)
  assert.equal(s.m.get(U, 'gmail')!.state, 'connected')
  await store.delete(U, 'google')
  await s.auto.sync(U)
  assert.equal(s.m.get(U, 'gmail')!.state, 'disconnected')
  assert.equal(s.m.get(U, 'web-search')!.state, 'connected')
})

test('접근 토큰 없는 공개 서버에서는 저장된 로그인이 있어도 개인 계정 앱을 켜지 않는다', async () => {
  const store = memoryTokenStore()
  await login(store, Object.values(GMAIL_SCOPES))
  const s = start(store, 'k', true)
  await s.auto.sync(U)
  assert.equal(s.m.get(U, 'gmail')!.state, 'disconnected')
  assert.equal(s.m.get(U, 'web-search')!.state, 'connected')
})

test('Google 로그인 한 번으로 모든 Google 앱 권한을 요청하고, 잠금 없는 서버에서는 거부', async () => {
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REDIRECT_URI: GOOGLE_ENV.redirectUri })
  try {
    for (const openToPublic of [false, true]) {
      const app = express()
      app.use((_req, res, next) => { res.locals.userId = U; next() })
      app.use(createConnectors({ openToPublic }).router)
      const server = app.listen(0)
      await new Promise((r) => server.once('listening', r))
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/connectors/google/login`, { method: 'POST' })
      const body = (await res.json()) as { authUrl?: string }
      server.close()
      if (openToPublic) {
        assert.equal(res.status, 403)
        assert.equal(body.authUrl, undefined)
        continue
      }
      const url = new URL(body.authUrl!)
      const asked = url.searchParams.get('scope')!
      for (const s of ['gmail.readonly', 'gmail.send', 'calendar.events', 'drive.file', 'documents.readonly', 'spreadsheets.readonly', 'presentations.readonly', 'contacts', 'tasks']) assert.match(asked, new RegExp(`/auth/${s}( |$)`))
      // Google blocks the whole login when drive.file and a YouTube scope are asked for together (400 invalid_request).
      assert.doesNotMatch(asked, /youtube/)
      // Google would add what this account allowed before (an old YouTube grant) and block the login the same way.
      assert.notEqual(url.searchParams.get('include_granted_scopes'), 'true')
    }
  } finally {
    for (const k of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI']) delete process.env[k]
  }
})

/** Just enough of the Supabase client for the token table. */
function fakeDb(opts: { missing?: boolean } = {}) {
  const rows = new Map<string, string>()
  let reads = 0
  const error = opts.missing ? { message: 'table connector_tokens not found' } : null
  const db = {
    from: () => ({
      select: () => ({ eq: (_a: string, u: string) => ({ eq: (_b: string, p: string) => ({ maybeSingle: async () => (reads++, { data: rows.has(u + p) ? { data: rows.get(u + p) } : null, error }) }) }) }),
      upsert: async (r: { user_id: string; provider: string; data: string }) => (error || rows.set(r.user_id + r.provider, r.data), { error }),
      delete: () => ({ eq: (_a: string, u: string) => ({ eq: async (_b: string, p: string) => (rows.delete(u + p), { error }) }) }),
    }),
  }
  return { db: db as unknown as SupabaseClient, rows, reads: () => reads }
}

test('로그인 저장: 암호화되어 재시작 뒤에도 남고, 같은 값을 반복해서 읽지 않는다', async () => {
  const f = fakeDb()
  await login(supabaseTokenStore(f.db, 'secret-secret-secret'), ['s1'])
  assert.ok(![...f.rows.values()].some((v) => v.includes('s1')))
  const restarted = supabaseTokenStore(f.db, 'secret-secret-secret')
  assert.deepEqual((await restarted.get(U, 'google'))!.scopes, ['s1'])
  await restarted.get(U, 'google')
  assert.equal(f.reads(), 1)
  assert.equal(restarted.persistent, true)
})

test('로그인 저장: 표가 없으면 저장되지 않는다고 사실대로 알린다', async () => {
  const store = supabaseTokenStore(fakeDb({ missing: true }).db, 'secret-secret-secret')
  await login(store, ['s1'])
  assert.equal(store.persistent, false)
  assert.deepEqual((await store.get(U, 'google'))!.scopes, ['s1'])
})

test('암호화 키: 따로 정한 값이 먼저, 없으면 서버 전용 Supabase 키에서 만들고, 둘 다 없으면 저장 안 함', () => {
  assert.equal(tokenSecret({ CONNECTOR_TOKEN_KEY: 'x'.repeat(16), SUPABASE_SERVICE_ROLE_KEY: 'svc' }), 'x'.repeat(16))
  const derived = tokenSecret({ SUPABASE_SERVICE_ROLE_KEY: 'svc' })!
  assert.ok(derived.length >= 16 && !derived.includes('svc'))
  assert.equal(tokenSecret({}), null)
})
