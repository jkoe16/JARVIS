/** Runs the real server with an access token: the host's health check must pass, everything else stays locked. */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

let child: ChildProcess
let base = ''

before(async () => {
  const probe = createServer().listen(0)
  await once(probe, 'listening')
  const port = (probe.address() as AddressInfo).port
  probe.close()
  base = `http://127.0.0.1:${port}/api`
  // No Supabase or AI keys: nothing outside this machine is touched.
  child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url))], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), APP_ACCESS_TOKEN: 'test-token', TAVILY_API_KEY: 'test' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await once(child.stdout!, 'data', { signal: AbortSignal.timeout(15_000) })
})
after(() => child.kill())

const status = async (path: string, token?: string) => (await fetch(base + path, { headers: token ? { 'x-access-token': token } : {} })).status

test('상태 확인 주소는 토큰 없이도 200 (막히면 Render 배포가 끝나지 않는다)', async () => {
  assert.equal(await status('/health'), 200)
})

test('나머지 API는 토큰이 없거나 틀리면 401, 맞으면 통과', async () => {
  for (const path of ['/memories', '/conversations', '/actions', '/connectors']) assert.equal(await status(path), 401, path)
  assert.equal((await fetch(base + '/transcribe', { method: 'POST' })).status, 401)
  assert.equal(await status('/connectors', 'wrong'), 401)
  assert.equal(await status('/connectors', 'test-token'), 200)
})

test('키가 있는 앱은 JARVIS를 열기만 해도 연결되어 있다', async () => {
  const res = await fetch(`${base}/connectors?mode=real`, { headers: { 'x-access-token': 'test-token' } })
  const { connectors } = (await res.json()) as { connectors: { id: string; state: string }[] }
  assert.equal(connectors.find((c) => c.id === 'web-search')?.state, 'connected')
  assert.equal(connectors.find((c) => c.id === 'youtube')?.state, 'disconnected') // no key
})
