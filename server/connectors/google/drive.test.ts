/** Google Drive tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run, U } from '../testkit.js'
import { DRIVE_SCOPES, driveConnector } from './drive.js'

const FILES = [
  { id: 'file000001', name: '회의록.txt', modifiedTime: '2026-12-01T00:00:00Z' },
  { id: 'file000002', name: '보고서 초안', modifiedTime: '2026-12-02T00:00:00Z' },
  { id: 'file000003', name: '보고서 최종', modifiedTime: '2026-12-03T00:00:00Z' },
]

function setup(status?: number) {
  return googleSetup(driveConnector, (url, init) => {
    if (status) return { status, json: {} }
    const p = url.pathname
    if (p === '/drive/v3/files') {
      const name = /name contains '(.*)' and/.exec(url.searchParams.get('q') ?? '')?.[1] ?? ''
      return { json: { files: FILES.filter((f) => f.name.includes(name)) } }
    }
    if (p === '/upload/drive/v3/files') return { json: { id: 'new0000001', name: '메모.txt' } }
    const m = /^\/drive\/v3\/files\/([^/]+)(\/permissions)?$/.exec(p)
    const f = FILES.find((x) => x.id === m?.[1])
    if (!f) return undefined
    if (m?.[2]) return { json: { id: 'perm1' } }
    return init.method === 'PATCH' ? { json: { id: f.id } } : { json: f }
  })
}

test('Drive: 조회는 메타데이터 범위만, 검색어 이스케이프', async () => {
  const s = setup()
  assert.deepEqual(await s.connect(['read']), [DRIVE_SCOPES.read])
  const r = await run(s.m, 'google-drive', 'search_files', { query: '보고서' })
  assert.equal(r.status, 'succeeded')
  assert.match(r.summary ?? '', /'보고서' 파일 2개\n· 보고서 초안/)
  await run(s.m, 'google-drive', 'search_files', { query: "a'b" })
  assert.match(s.apiCalls().at(-1)!.url.searchParams.get('q')!, /name contains 'a\\'b' and trashed = false/)
  assert.equal((await run(s.m, 'google-drive', 'search_files', {})).code, 'invalid_args')
})

test('Drive: 업로드·삭제·공유는 승인 전 호출 없음, 삭제는 휴지통, 애매하면 거부', async () => {
  const s = setup()
  const asked = await s.connect(['read', 'dangerous'])
  assert.deepEqual(asked.sort(), [DRIVE_SCOPES.read, DRIVE_SCOPES.dangerous].sort())
  const p = await s.m.execute(U, { connector: 'google-drive', capability: 'delete_file', args: { query: '회의록' } })
  assert.equal(p.status, 'needs_approval')
  assert.equal(s.apiCalls().length, 0)
  assert.ok(p.status === 'needs_approval')
  const done = await s.m.approve(U, p.callId)
  assert.ok(done.status === 'done' && done.ok)
  const patch = s.apiCalls().find((c) => c.init.method === 'PATCH')!
  assert.deepEqual(JSON.parse(patch.body), { trashed: true })

  const amb = await run(s.m, 'google-drive', 'delete_file', { query: '보고서' })
  assert.equal(amb.code, 'invalid_args')
  assert.equal(s.apiCalls().filter((c) => c.init.method === 'PATCH').length, 1)

  const up = await run(s.m, 'google-drive', 'upload_file', { name: '메모.txt', content: '안녕' })
  assert.equal(up.status, 'succeeded')
  const upCall = s.apiCalls().find((c) => c.url.pathname.startsWith('/upload'))!
  assert.match(upCall.body, /안녕/)
  assert.equal((await run(s.m, 'google-drive', 'upload_file', { name: '../x', content: '' })).code, 'invalid_args')

  const sh = await run(s.m, 'google-drive', 'share_file', { query: '회의록', email: 'a@b.com' })
  assert.equal(sh.status, 'succeeded')
  const perm = s.apiCalls().find((c) => c.url.pathname.endsWith('/permissions'))!
  assert.equal(perm.url.searchParams.get('sendNotificationEmail'), 'false')
  assert.deepEqual(JSON.parse(perm.body), { type: 'user', role: 'reader', emailAddress: 'a@b.com' })
  assert.equal((await run(s.m, 'google-drive', 'share_file', { query: '회의록', email: 'nope' })).code, 'invalid_args')
})

test('Drive: 권한 없는 기능 거부, 할당량 초과', async () => {
  const s = setup()
  await s.connect(['read'])
  assert.equal((await run(s.m, 'google-drive', 'upload_file', { name: 'a.txt', content: 'x' })).code, 'permission_denied')
  const q = setup(429)
  await q.connect(['read'])
  assert.equal((await run(q.m, 'google-drive', 'search_files', { query: 'x' })).code, 'quota_exceeded')
  assert.equal(q.apiCalls().length, 1)
})
