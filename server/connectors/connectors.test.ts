/**
 * Connector system tests (mock only: no real service, no PC control, no network, no DB).
 * Run: npm run test:connectors
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogConnectors } from './catalog.js'
import { localAgentConnector, type LocalAgentTransport } from './localAgent.js'
import { ConnectorManager } from './manager.js'
import { mockConnector } from './mock.js'
import type { AppConnector } from './types.js'

const U = 'user-a'
function setup() {
  const m = new ConnectorManager({ timeoutMs: 200 })
  for (const c of catalogConnectors()) m.register(c)
  m.register(mockConnector())
  return m
}

test('등록 및 조회: 카탈로그 전체가 planned로 등록된다', () => {
  const m = setup()
  const all = m.list(U)
  for (const id of ['gmail', 'outlook', 'kakaotalk', 'spotify', 'github', 'naver-search', 'win-notepad', 'android-sms'])
    assert.ok(m.has(id), id)
  assert.ok(all.length >= 70)
  assert.ok(all.filter((c) => c.id !== 'mock-notes').every((c) => c.mode === 'planned' && c.state === 'unavailable'))
  assert.equal(m.get(U, 'mock-notes')?.mode, 'mock')
  assert.equal(m.list(U, { category: 'windows' }).every((c) => c.category === 'windows'), true)
  assert.equal(m.get(U, 'nope'), null)
})

test('등록 검증: 잘못된 정의와 중복은 거부된다', () => {
  const m = setup()
  assert.throws(() => m.register(mockConnector()), /already registered/)
  assert.throws(() => m.register(mockConnector('Bad ID')), /invalid connector id/)
  const bad: AppConnector = {
    info: { ...mockConnector('x').info, id: 'bad-danger', capabilities: [{ name: 'del', label: '삭제', risk: 'dangerous', scope: 'dangerous', needsApproval: false }] },
    execute: async () => ({ ok: true, summary: '' }),
  }
  assert.throws(() => m.register(bad), /must need approval/)
})

test('위험 기능은 카탈로그에서 항상 승인 필요', () => {
  for (const c of catalogConnectors()) for (const cap of c.info.capabilities) if (cap.risk === 'dangerous') assert.equal(cap.needsApproval, true, `${c.info.id}.${cap.name}`)
})

test('planned 앱은 연결·실행 시 미지원으로 보고한다', async () => {
  const m = setup()
  const c = await m.connect(U, 'gmail')
  assert.equal(c.ok, false)
  assert.equal(!c.ok && c.code, 'not_supported')
  const r = await m.execute(U, { connector: 'gmail', capability: 'send_mail' })
  assert.equal(r.status, 'rejected')
  assert.equal(r.status === 'rejected' && r.code, 'not_supported')
})

test('연결 상태와 최소 권한: 기본은 read만', async () => {
  const m = setup()
  assert.equal((await m.execute(U, { connector: 'mock-notes', capability: 'list_notes' })).status, 'rejected') // not connected
  const c = await m.connect(U, 'mock-notes')
  assert.ok(c.ok)
  assert.deepEqual(m.get(U, 'mock-notes')?.grantedScopes, ['read'])
  assert.equal(m.get('user-b', 'mock-notes')?.state, 'disconnected') // per-user state

  const denied = await m.execute(U, { connector: 'mock-notes', capability: 'add_note', args: { text: 'a' } })
  assert.equal(denied.status === 'rejected' && denied.code, 'permission_denied')

  assert.ok(m.setPermissions(U, 'mock-notes', { grant: ['write'] }).ok)
  const ok = await m.execute(U, { connector: 'mock-notes', capability: 'add_note', args: { text: 'a' } })
  assert.equal(ok.status === 'done' && ok.ok, true)

  assert.equal(m.setPermissions(U, 'mock-notes', { grant: ['root'] }).ok, false)
  m.setPermissions(U, 'mock-notes', { revoke: ['write'] })
  assert.equal((await m.execute(U, { connector: 'mock-notes', capability: 'add_note', args: { text: 'b' } })).status, 'rejected')

  await m.disconnect(U, 'mock-notes')
  assert.equal(m.get(U, 'mock-notes')?.state, 'disconnected')
  assert.deepEqual(m.get(U, 'mock-notes')?.grantedScopes, [])
})

test('명령 전달 및 오류 처리', async () => {
  const m = setup()
  await m.connect(U, 'mock-notes', ['read', 'write'])
  const unknownCap = await m.execute(U, { connector: 'mock-notes', capability: 'nope' })
  assert.equal(unknownCap.status === 'rejected' && unknownCap.code, 'not_supported')
  const unknownApp = await m.execute(U, { connector: 'nope', capability: 'x' })
  assert.equal(unknownApp.status === 'rejected' && unknownApp.code, 'not_found')
  const badArgs = await m.execute(U, { connector: 'mock-notes', capability: 'add_note', args: { text: '' } })
  assert.equal(badArgs.status === 'done' && badArgs.results[0].code, 'invalid_args')
  const thrown = await m.execute(U, { connector: 'mock-notes', capability: 'fail' })
  assert.equal(thrown.status === 'done' && thrown.results[0].status, 'failed')
  assert.equal(thrown.status === 'done' && thrown.results[0].error, '앱 실행 중 오류가 발생했습니다.')

  const slow: AppConnector = { ...mockConnector('slow-app'), execute: () => new Promise(() => {}) }
  m.register(slow)
  await m.connect(U, 'slow-app')
  const t = await m.execute(U, { connector: 'slow-app', capability: 'list_notes' })
  assert.equal(t.status === 'done' && t.results[0].code, 'timeout')

  assert.ok(m.history(U).some((h) => h.status === 'failed'))
  assert.ok(m.history(U).length >= 3)
})

test('승인: 위험 기능은 승인 전 실행되지 않고, 취소·재검증된다', async () => {
  const m = setup()
  await m.connect(U, 'mock-notes', ['read', 'dangerous'])
  const p = await m.execute(U, { connector: 'mock-notes', capability: 'send_note', args: { to: '나', text: 'x' } })
  assert.equal(p.status, 'needs_approval')
  if (p.status !== 'needs_approval') return
  assert.equal(m.history(U)[0].status, 'needs_approval')
  assert.equal((await m.approve('user-b', p.callId)).status, 'rejected') // other user cannot approve
  const done = await m.approve(U, p.callId)
  assert.equal(done.status === 'done' && done.ok, true)
  assert.equal((await m.approve(U, p.callId)).status, 'rejected') // only once

  const p2 = await m.execute(U, { connector: 'mock-notes', capability: 'send_note', args: { to: '나' } })
  assert.ok(p2.status === 'needs_approval' && m.cancel(U, p2.callId))

  const p3 = await m.execute(U, { connector: 'mock-notes', capability: 'send_note', args: { to: '나' } })
  m.setPermissions(U, 'mock-notes', { revoke: ['dangerous'] })
  const r3 = p3.status === 'needs_approval' ? await m.approve(U, p3.callId) : null
  assert.equal(r3?.status === 'rejected' && r3.code, 'permission_denied') // re-checked at approval
})

test('여러 앱 연속 실행: 이전 결과 전달, 실패 시 나머지 건너뜀', async () => {
  const m = setup()
  m.register(mockConnector('mock-b'))
  await m.connect(U, 'mock-notes', ['read', 'write'])
  await m.connect(U, 'mock-b', ['write'])
  const r = await m.execute(U, [
    { connector: 'mock-notes', capability: 'add_note', args: { text: '회의록' } },
    { connector: 'mock-b', capability: 'add_note', args: { text: '받음: {{prev}}' } },
  ])
  assert.equal(r.status === 'done' && r.ok, true)
  assert.match(r.status === 'done' ? (r.results[1].summary ?? '') : '', /받음: \[모의\] 메모 추가: 회의록/)

  const f = await m.execute(U, [
    { connector: 'mock-notes', capability: 'fail' },
    { connector: 'mock-b', capability: 'add_note', args: { text: 'x' } },
  ])
  assert.deepEqual(f.status === 'done' && f.results.map((x) => x.status), ['failed', 'skipped'])

  // A missing permission in any step: nothing runs.
  const pre = await m.execute(U, [
    { connector: 'mock-notes', capability: 'add_note', args: { text: 'y' } },
    { connector: 'mock-b', capability: 'list_notes' },
  ])
  assert.equal(pre.status === 'rejected' && pre.step, 1)
  const notes = await m.execute(U, { connector: 'mock-notes', capability: 'list_notes' })
  assert.deepEqual(notes.status === 'done' && notes.results[0].data, ['회의록'])

  assert.equal((await m.execute(U, Array(6).fill({ connector: 'mock-notes', capability: 'list_notes' }))).status, 'rejected')
})

test('AI 선택 확장: 키워드로 앱 후보, 실행 가능 목록', async () => {
  const m = setup()
  assert.equal(m.select(U, '메모장 열어서 회의록 적어줘')[0]?.id, 'win-notepad')
  assert.equal(m.select(U, '카톡으로 보내줘')[0]?.id, 'kakaotalk')
  assert.equal(m.select(U, '스포티파이에서 노래 틀어줘')[0]?.id, 'spotify')
  assert.deepEqual(m.select(U, ''), [])
  assert.equal(m.describeForPlanner(U), '')
  await m.connect(U, 'mock-notes', ['read', 'dangerous'])
  const d = m.describeForPlanner(U)
  assert.match(d, /mock-notes\.list_notes/)
  assert.match(d, /mock-notes\.send_note.*승인 필요/)
  assert.doesNotMatch(d, /add_note/) // write not granted
})

test('확장 구조: planned 앱을 로컬 에이전트 연결로 교체', async () => {
  const m = setup()
  let online = false
  const sent: string[] = []
  const transport: LocalAgentTransport = {
    platform: 'windows',
    online: () => online,
    send: async (_u, req) => {
      sent.push(`${req.connector}.${req.capability}`)
      return { id: req.id, ok: true, summary: '[모의 에이전트] 메모장 실행' }
    },
  }
  const info = m.get(U, 'win-notepad')!
  m.register(localAgentConnector(info, transport), { replace: true })
  assert.equal(m.get(U, 'win-notepad')?.mode, 'real')

  const off = await m.connect(U, 'win-notepad', ['write'])
  assert.equal(!off.ok && off.code, 'agent_offline')
  assert.equal(m.get(U, 'win-notepad')?.state, 'unavailable')

  online = true
  assert.ok((await m.connect(U, 'win-notepad', ['write'])).ok)
  const r = await m.execute(U, { connector: 'win-notepad', capability: 'open' })
  assert.equal(r.status === 'done' && r.ok, true)
  assert.deepEqual(sent, ['win-notepad.open'])

  online = false // PC went to sleep
  const r2 = await m.execute(U, { connector: 'win-notepad', capability: 'open' })
  assert.equal(r2.status === 'done' && r2.results[0].code, 'agent_offline')
  assert.equal(m.get(U, 'win-notepad')?.state, 'unavailable')
})

test('사용자 정의 앱 추가', async () => {
  const m = setup()
  m.register({
    info: { id: 'my-app', name: '내 앱', category: 'custom', platforms: ['web'], mode: 'mock', auth: 'none', keywords: ['내앱'], capabilities: [{ name: 'ping', label: '확인', risk: 'read', scope: 'read', needsApproval: false }] },
    execute: async () => ({ ok: true, summary: 'pong' }),
  })
  await m.connect(U, 'my-app')
  const r = await m.execute(U, { connector: 'my-app', capability: 'ping' })
  assert.equal(r.status === 'done' && r.results[0].summary, 'pong')
  assert.ok(m.unregister('my-app'))
  assert.equal(m.has('my-app'), false)
})
