/** Google Sheets tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { SHEETS_SCOPES, sheetsConnector } from './sheets.js'

const ID = 'sheet_aaaaaaaaaaaaaaaaaaaaaa'
function setup(values: unknown[][] = [['이름', '점수'], ['철수', 90]]) {
  return googleSetup(sheetsConnector, (url, init) => {
    if (url.pathname === '/drive/v3/files') return { json: { files: [{ id: ID, name: '성적표' }] } }
    if (url.pathname === '/v4/spreadsheets' && init.method === 'POST') return { json: { spreadsheetId: ID } }
    if (url.pathname === `/v4/spreadsheets/${ID}/values/A1:append`) return { json: {} }
    if (url.pathname.startsWith(`/v4/spreadsheets/${ID}/values/`)) return { json: { values } }
    return undefined
  })
}

test('Sheets: 이름으로 찾아 표를 줄 단위로 읽는다', async () => {
  const s = setup()
  assert.deepEqual((await s.connect(['read'])).sort(), SHEETS_SCOPES.read.split(' ').sort())
  const r = await run(s.m, 'google-sheets', 'read_sheet', { query: '성적표' })
  assert.equal(r.status, 'succeeded')
  assert.equal((r.data as { body: string }).body, '이름 | 점수\n철수 | 90')
  assert.equal(decodeURIComponent(s.apiCalls().at(-1)!.url.pathname).split('/values/')[1], 'A1:Z100')
})

test('Sheets: 지정한 범위는 그대로, 이상한 범위는 호출 없이 거부', async () => {
  const s = setup()
  await s.connect(['read'])
  await run(s.m, 'google-sheets', 'read_sheet', { id: ID, range: '시트 1!B2:C5' })
  assert.equal(decodeURIComponent(s.apiCalls().at(-1)!.url.pathname).split('/values/')[1], '시트 1!B2:C5')
  const n = s.apiCalls().length
  assert.equal((await run(s.m, 'google-sheets', 'read_sheet', { id: ID, range: '../x?y' })).code, 'invalid_args')
  assert.equal(s.apiCalls().length, n)
})

test('Sheets: 행 추가는 수식으로 해석되지 않게 RAW로 보낸다', async () => {
  const s = setup()
  assert.ok((await s.connect(['read', 'write'])).includes(SHEETS_SCOPES.write))
  const r = await run(s.m, 'google-sheets', 'append_row', { id: ID, values: '영희, =1+1' })
  assert.equal(r.status, 'succeeded')
  const call = s.apiCalls().at(-1)!
  assert.equal(call.url.searchParams.get('valueInputOption'), 'RAW')
  assert.deepEqual(JSON.parse(call.body).values, [['영희', '=1+1']])
})

test('Sheets: 새 시트는 제목이 필요하고 링크를 돌려준다', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  assert.equal((await run(s.m, 'google-sheets', 'create_sheet', {})).code, 'invalid_args')
  const r = await run(s.m, 'google-sheets', 'create_sheet', { title: '가계부' })
  assert.match((r as { summary: string }).summary, new RegExp(`가계부\\nhttps://docs.google.com/spreadsheets/d/${ID}/edit`))
})
