/** KakaoTalk "send to me" tests. MOCK ONLY: a fake fetch stands in for Kakao; nothing is sent. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAutoConnect } from '../auto.js'
import { ConnectorManager } from '../manager.js'
import { fakeFetch, header, run, U, type Route } from '../testkit.js'
import { memoryTokenStore } from '../tokenStore.js'
import { KakaoOAuth, kakaoConnector } from './kakao.js'

const ENV = { KAKAO_REST_API_KEY: 'rest', KAKAO_CLIENT_SECRET: 'sec', KAKAO_REDIRECT_URI: 'https://jarvis.example.com/oauth/kakao/callback' }
const TOKEN = { access_token: 'at', refresh_token: 'rt', expires_in: 21599, refresh_token_expires_in: 5184000, scope: 'talk_message' }

function setup(route: Route = () => ({ json: { result_code: 0 } }), env: Record<string, string> = ENV) {
  const api = fakeFetch(route)
  const store = memoryTokenStore()
  const oauth = new KakaoOAuth(store, env, api.fn)
  const m = new ConnectorManager({ timeoutMs: 1000 })
  m.register(kakaoConnector(oauth, api.fn))
  return { m, oauth, store, calls: api.calls, auto: createAutoConnect(m, store) }
}
const login = (s: ReturnType<typeof setup>, expiresAt = Date.now() + 3_600_000) => s.store.set(U, 'kakao', { accessToken: 'at', refreshToken: 'rt', expiresAt, scopes: ['talk_message'] })
const stateOf = (url: string) => new URL(url).searchParams.get('state')!

test('카카오: 로그인 주소에 필요한 권한만 요청하고, 돌아오면 토큰을 저장해 저절로 연결된다', async () => {
  const s = setup(() => ({ json: TOKEN }))
  const url = new URL(s.oauth.authUrl(U))
  assert.equal(url.origin + url.pathname, 'https://kauth.kakao.com/oauth/authorize')
  assert.equal(url.searchParams.get('scope'), 'talk_message')
  assert.equal(url.searchParams.get('redirect_uri'), ENV.KAKAO_REDIRECT_URI)
  await s.oauth.handleCallback('code1', stateOf(url.href))
  const body = new URLSearchParams(s.calls[0].body)
  assert.equal(body.get('code'), 'code1')
  assert.equal(body.get('client_secret'), 'sec')
  await s.auto.sync(U)
  assert.equal(s.m.get(U, 'kakaotalk')!.state, 'connected')
  await assert.rejects(s.oauth.handleCallback('code2', stateOf(url.href)), /state_invalid/) // single use
})

test('카카오: 메시지 전송에 동의하지 않았으면 연결하지 않는다', async () => {
  const s = setup(() => ({ json: { ...TOKEN, scope: 'profile_nickname' } }))
  await s.oauth.handleCallback('c', stateOf(s.oauth.authUrl(U)))
  await s.auto.sync(U)
  assert.equal(s.m.get(U, 'kakaotalk')!.state, 'disconnected')
})

test('카카오: 리다이렉트 주소를 안 적으면 Render 주소로 만든다. 키가 없으면 설정 안내', async () => {
  const s = setup(undefined, { KAKAO_REST_API_KEY: 'rest', RENDER_EXTERNAL_URL: 'https://x.onrender.com' })
  assert.equal(new URL(s.oauth.authUrl(U)).searchParams.get('redirect_uri'), 'https://x.onrender.com/oauth/kakao/callback')
  const c = await setup(undefined, {}).m.connect(U, 'kakaotalk')
  assert.ok(!c.ok && c.code === 'not_configured' && /KAKAO_REST_API_KEY/.test(c.error))
})

test('카카오: 승인한 뒤에만 나에게 보낸다', async () => {
  const s = setup()
  await login(s)
  await s.auto.sync(U)
  const out = await s.m.execute(U, { connector: 'kakaotalk', capability: 'send_to_me', args: { text: '우유 사기' } })
  assert.equal(out.status, 'needs_approval')
  assert.equal(s.calls.length, 0)
  assert.ok(out.status === 'needs_approval')
  const done = await s.m.approve(U, out.callId)
  assert.ok(done.status === 'done' && done.ok)
  assert.equal(s.calls[0].url.href, 'https://kapi.kakao.com/v2/api/talk/memo/default/send')
  assert.equal(header(s.calls[0], 'Authorization'), 'Bearer at')
  assert.deepEqual(JSON.parse(new URLSearchParams(s.calls[0].body).get('template_object')!), {
    object_type: 'text', text: '우유 사기', link: { web_url: 'https://jarvis.example.com', mobile_web_url: 'https://jarvis.example.com' },
  })
})

test('카카오: 200자가 넘으면 나눠 보내고, 중간에 실패하면 몇 개까지 갔는지 알린다', async () => {
  const long = '가'.repeat(450)
  const s = setup()
  await login(s)
  await s.auto.sync(U)
  await run(s.m, 'kakaotalk', 'send_to_me', { text: long })
  const texts = s.calls.map((c) => JSON.parse(new URLSearchParams(c.body).get('template_object')!).text as string)
  assert.deepEqual(texts.map((t) => t.length), [200, 200, 50])
  assert.equal(texts.join(''), long)

  let n = 0
  const f = setup(() => (++n === 2 ? { status: 500, json: {} } : { json: { result_code: 0 } }))
  await login(f)
  await f.auto.sync(U)
  const r = (await run(f.m, 'kakaotalk', 'send_to_me', { text: long })) as { error?: string }
  assert.match(r.error ?? '', /3개 중 1개만/)
  assert.equal(f.calls.length, 2)
  assert.equal(((await run(f.m, 'kakaotalk', 'send_to_me', { text: '가'.repeat(1001) })) as { code?: string }).code, 'invalid_args')
})

test('카카오: 만료되면 새로 받고, 새 갱신 토큰이 없으면 쓰던 것을 유지한다', async () => {
  const s = setup((url) => (url.host === 'kauth.kakao.com' ? { json: { access_token: 'new', expires_in: 21599 } } : { json: { result_code: 0 } }))
  await login(s, Date.now() - 1000)
  await s.auto.sync(U)
  await run(s.m, 'kakaotalk', 'send_to_me', { text: 'x' })
  assert.equal(header(s.calls[1], 'Authorization'), 'Bearer new')
  const t = await s.store.get(U, 'kakao')
  assert.deepEqual([t?.accessToken, t?.refreshToken, t?.scopes], ['new', 'rt', ['talk_message']])
})

test('카카오: 로그인이 끊겼으면 저장된 로그인을 지우고 다시 로그인하게 한다', async () => {
  const s = setup(() => ({ status: 400, json: { error: 'invalid_grant', error_code: 'KOE322' } }))
  await login(s, Date.now() - 1000)
  await s.auto.sync(U)
  const r = (await run(s.m, 'kakaotalk', 'send_to_me', { text: 'x' })) as { code?: string }
  assert.equal(r.code, 'auth_required')
  assert.equal(await s.store.get(U, 'kakao'), null)
})

test('카카오: 로그아웃하면 카카오 연결도 끊는다', async () => {
  const s = setup()
  await login(s)
  await s.oauth.logout(U)
  assert.equal(s.calls[0].url.href, 'https://kapi.kakao.com/v1/user/unlink')
  assert.equal(await s.store.get(U, 'kakao'), null)
})
