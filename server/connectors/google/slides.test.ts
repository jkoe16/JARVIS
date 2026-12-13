/** Google Slides tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { SLIDES_SCOPES, slidesConnector } from './slides.js'

const ID = 'slide_aaaaaaaaaaaaaaaaaaaaaa'
const shape = (content: string) => ({ shape: { text: { textElements: [{}, { textRun: { content } }] } } })
function setup() {
  return googleSetup(slidesConnector, (url, init) => {
    if (url.pathname === '/drive/v3/files') return { json: { files: [{ id: ID, name: '발표' }] } }
    if (url.pathname === '/v1/presentations' && init.method === 'POST') return { json: { presentationId: ID } }
    if (url.pathname === `/v1/presentations/${ID}:batchUpdate`) return { json: {} }
    if (url.pathname === `/v1/presentations/${ID}`) return { json: { presentationId: ID, title: '발표', slides: [{ pageElements: [shape('소개\n'), shape('안녕하세요\n')] }, { pageElements: [{}] }] } }
    return undefined
  })
}

test('Slides: 슬라이드별 글자를 번호와 함께 읽는다', async () => {
  const s = setup()
  assert.deepEqual((await s.connect(['read'])).sort(), SLIDES_SCOPES.read.split(' ').sort())
  const r = await run(s.m, 'google-slides', 'read_slides', { query: '발표' })
  assert.equal(r.status, 'succeeded')
  assert.equal((r.data as { body: string }).body, '1. 소개 / 안녕하세요\n2. (글자 없음)')
})

test('Slides: 빈 줄로 나눈 내용이 슬라이드마다 제목과 본문이 된다', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  const r = await run(s.m, 'google-slides', 'create_slides', { title: '계획', content: '목표\n1등\n열심히\n\n일정' })
  assert.equal(r.status, 'succeeded')
  const reqs = JSON.parse(s.apiCalls().at(-1)!.body).requests as { createSlide?: unknown; insertText?: { text: string } }[]
  assert.equal(reqs.filter((x) => x.createSlide).length, 2)
  assert.deepEqual(reqs.flatMap((x) => (x.insertText ? [x.insertText.text] : [])), ['목표', '1등\n열심히', '일정'])
})

test('Slides: 내용이 없으면 만들기만 한다', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  assert.equal((await run(s.m, 'google-slides', 'create_slides', { title: '빈 발표' })).status, 'succeeded')
  assert.equal(s.apiCalls().length, 1)
})
