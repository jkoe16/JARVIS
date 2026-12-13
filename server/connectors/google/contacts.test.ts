/** Google Contacts tests. MOCK ONLY: fake fetch, nothing is sent anywhere. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { googleSetup, run } from '../testkit.js'
import { CONTACTS_SCOPES, contactsConnector } from './contacts.js'

const person = { names: [{ displayName: '김철수' }], phoneNumbers: [{ value: '010-0000-0000' }], emailAddresses: [{ value: 'kim@example.com' }] }
function setup() {
  return googleSetup(contactsConnector, (url, init) => {
    if (url.pathname === '/v1/people:searchContacts') return { json: { results: url.searchParams.get('query') === '철수' ? [{ person }] : [] } }
    if (url.pathname === '/v1/people:createContact' && init.method === 'POST') return { json: { resourceName: 'people/c1' } }
    return undefined
  })
}

test('Contacts: 이름으로 찾아 전화와 이메일을 보여준다 (Google 권장 예열 호출 포함)', async () => {
  const s = setup()
  assert.deepEqual(await s.connect(['read']), [CONTACTS_SCOPES.read])
  const r = await run(s.m, 'google-contacts', 'search_contacts', { query: '철수' })
  assert.equal((r as { summary: string }).summary, "'철수' 연락처 1개\n· 김철수 010-0000-0000 kim@example.com")
  assert.deepEqual(s.apiCalls().map((c) => c.url.searchParams.get('query')), ['', '철수'])
  assert.equal((await run(s.m, 'google-contacts', 'search_contacts', {})).code, 'invalid_args')
})

test('Contacts: 추가는 이름과 연락 수단이 필요하고 이메일 형식을 확인한다', async () => {
  const s = setup()
  await s.connect(['read', 'write'])
  assert.equal((await run(s.m, 'google-contacts', 'add_contact', { name: '이영희' })).code, 'invalid_args')
  assert.equal((await run(s.m, 'google-contacts', 'add_contact', { name: '이영희', email: 'x' })).code, 'invalid_args')
  assert.equal(s.apiCalls().length, 0)
  assert.equal((await run(s.m, 'google-contacts', 'add_contact', { name: '이영희', phone: '010-1111-1111' })).status, 'succeeded')
  assert.deepEqual(JSON.parse(s.apiCalls()[0].body), { names: [{ givenName: '이영희' }], phoneNumbers: [{ value: '010-1111-1111' }] })
})
