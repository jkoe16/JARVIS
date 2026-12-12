/** Google Docs tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { DOCS_SCOPES, docsConnector } from './docs.js'

const DOC_ID = 'doc_aaaaaaaaaaaaaaaaaaaaaaaa'
function setup() {
  return googleSetup(docsConnector, (url, init) => {
    if (url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? ''
      return { json: { files: q.includes("'회의록'") ? [{ id: DOC_ID, name: '회의록' }] : q.includes("'보고서'") ? [{ id: DOC_ID, name: '보고서 1' }, { id: `${DOC_ID}b`, name: '보고서 2' }] : [] } }
    }
    if (url.pathname === '/v1/documents' && init.method === 'POST') return { json: { documentId: DOC_ID, title: '새 문서' } }
    if (url.pathname === `/v1/documents/${DOC_ID}:batchUpdate`) return { json: {} }
    if (url.pathname === `/v1/documents/${DOC_ID}`)
      return { json: { documentId: DOC_ID, title: '회의록', body: { content: [{ endIndex: 1 }, { endIndex: 12, paragraph: { elements: [{ textRun: { content: '내일 2시 회의\n' } }] } }] } } }
    return undefined
  })
}

test('Docs: 읽기는 이름으로 찾아 본문 반환, 링크도 허용, 애매하면 거부', async () => {
  const s = setup()
  assert.deepEqual((await s.connect(['read'])).sort(), DOCS_SCOPES.read.split(' ').sort())
  const r = await run(s.m, 'google-docs', 'read_doc', { query: '회의록' })
  assert.equal(r.status, 'succeeded')
  assert.equal((r.data as { body: string }).body, '내일 2시 회의')
  const byLink = await run(s.m, 'google-docs', 'read_doc', { id: `https://docs.google.com/document/d/${DOC_ID}/edit` })
  assert.equal(byLink.status, 'succeeded')
  assert.equal((await run(s.m, 'google-docs', 'read_doc', { query: '보고서' })).code, 'invalid_args')
  assert.equal((await run(s.m, 'google-docs', 'read_doc', { id: '../../x' })).code, 'invalid_args')
})

test('Docs: 작성은 drive.file 범위, 승인 후 생성과 본문 입력', async () => {
  const s = setup()
  const asked = await s.connect(['read', 'write'])
  assert.ok(asked.includes(DOCS_SCOPES.write))
  assert.equal((await run(s.m, 'google-docs', 'create_doc', {})).code, 'invalid_args')
  const c = await run(s.m, 'google-docs', 'create_doc', { title: '새 문서', content: '첫 줄' })
  assert.equal(c.status, 'succeeded')
  const batch = s.apiCalls().find((x) => x.url.pathname.endsWith(':batchUpdate'))!
  assert.deepEqual(JSON.parse(batch.body).requests[0].insertText, { location: { index: 1 }, text: '첫 줄' })
  const a = await run(s.m, 'google-docs', 'append_doc', { query: '회의록', content: '추가' })
  assert.equal(a.status, 'succeeded')
  const last = s.apiCalls().filter((x) => x.url.pathname.endsWith(':batchUpdate')).at(-1)!
  assert.deepEqual(JSON.parse(last.body).requests[0].insertText.location, { index: 11 })
})

test('Docs: 작성 권한 없으면 거부', async () => {
  const s = setup()
  await s.connect(['read'])
  assert.equal((await run(s.m, 'google-docs', 'create_doc', { title: 'x' })).code, 'permission_denied')
  assert.equal(s.apiCalls().length, 0)
})
