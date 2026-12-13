/** Connector routes: a server without an access token must not hold anyone's personal login. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { createConnectors } from './router.js'

async function withServer(openToPublic: boolean, fn: (base: string) => Promise<void>) {
  const app = express()
  app.use(express.json())
  app.use((_req, res, next) => { res.locals.userId = 'default'; next() })
  const c = createConnectors({ openToPublic })
  app.use(c.publicRouter)
  app.use(c.router)
  const server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.close()
  }
}
const connect = async (base: string, id: string) => {
  const r = await fetch(`${base}/connectors/${id}/connect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  return { status: r.status, body: (await r.json()) as { code: string; error: string } }
}

test('접근 토큰 없는 공개 서버에서는 개인 계정(OAuth) 앱을 연결하지 않는다', async () => {
  await withServer(true, async (base) => {
    const r = await connect(base, 'gmail')
    assert.equal(r.status, 403)
    assert.match(r.body.error, /APP_ACCESS_TOKEN/)
    assert.notEqual((await connect(base, 'youtube')).status, 403) // no personal data
    assert.equal(((await (await fetch(`${base}/connectors/status`)).json()) as { openToPublic: boolean }).openToPublic, true)
  })
})

test('잠긴 서버에서는 평소처럼 연결을 시도한다', async () => {
  await withServer(false, async (base) => assert.equal((await connect(base, 'gmail')).body.code, 'not_configured'))
})

test('새 앱이 실제 앱으로 등록되어 있다', () => {
  const real = createConnectors().manager.list('u', { mode: 'real' }).map((c) => c.id)
  for (const id of ['google-sheets', 'google-slides', 'google-contacts', 'google-tasks', 'youtube', 'web-search', 'kakaotalk']) assert.ok(real.includes(id), id)
})

test('카카오 로그인: 상태를 알려주고, 로그인 주소를 주고, 잘못된 복귀와 잠금 없는 서버는 거부한다', async () => {
  Object.assign(process.env, { KAKAO_REST_API_KEY: 'rest', KAKAO_REDIRECT_URI: 'http://localhost:3001/oauth/kakao/callback' })
  try {
    const login = async (base: string) => fetch(`${base}/connectors/kakao/login`, { method: 'POST' })
    await withServer(false, async (base) => {
      const status = (await (await fetch(`${base}/connectors/status`)).json()) as { kakao: unknown }
      assert.deepEqual(status.kakao, { configured: true, loggedIn: false })
      assert.match(((await (await login(base)).json()) as { authUrl: string }).authUrl, /^https:\/\/kauth\.kakao\.com\/oauth\/authorize\?/)
      assert.equal((await fetch(`${base}/connectors/kakao/logout`, { method: 'POST' })).status, 200)
      const back = await fetch(`${base}/oauth/kakao/callback?code=c&state=wrong`)
      assert.equal(back.status, 400)
      assert.match(await back.text(), /만료되었거나/)
    })
    await withServer(true, async (base) => assert.equal((await login(base)).status, 403))
  } finally {
    delete process.env.KAKAO_REST_API_KEY
    delete process.env.KAKAO_REDIRECT_URI
  }
})
