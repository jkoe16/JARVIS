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
  app.use(createConnectors({ openToPublic }).router)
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
    assert.notEqual((await connect(base, 'naver-news')).status, 403) // no personal data
    assert.equal(((await (await fetch(`${base}/connectors/status`)).json()) as { openToPublic: boolean }).openToPublic, true)
  })
})

test('잠긴 서버에서는 평소처럼 연결을 시도한다', async () => {
  await withServer(false, async (base) => assert.equal((await connect(base, 'gmail')).body.code, 'not_configured'))
})

test('새 앱이 실제 앱으로 등록되어 있다', () => {
  const real = createConnectors().manager.list('u', { mode: 'real' }).map((c) => c.id)
  for (const id of ['google-sheets', 'google-slides', 'google-contacts', 'google-tasks', 'youtube', 'web-search']) assert.ok(real.includes(id), id)
})
