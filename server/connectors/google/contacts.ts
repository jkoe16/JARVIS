import type { AppConnector } from '../types.js'
import { defineConnector, EMAIL_RE, int, invalid, listSummary, str } from '../rest.js'
import { googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Contacts connector (official People API v1, free).
 *   read  -> contacts.readonly
 *   write -> contacts (the only scope Google offers for adding; JARVIS never edits or deletes contacts)
 */
const API = 'https://people.googleapis.com/v1'
export const CONTACTS_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/contacts.readonly',
  write: 'https://www.googleapis.com/auth/contacts',
}
type Person = { names?: { displayName?: string }[]; phoneNumbers?: { value?: string }[]; emailAddresses?: { value?: string }[] }

export function contactsConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, CONTACTS_SCOPES, fetchFn)
  return defineConnector({
    id: 'google-contacts',
    name: 'Google Contacts',
    category: 'google',
    platforms: ['web', 'android'],
    auth: 'oauth',
    keywords: ['구글연락처', '연락처', '주소록', '전화번호'],
    description: 'Google People 공식 API. 연락처 검색과 추가. 수정·삭제는 하지 않습니다.',
    caps: 'search_contacts:r:연락처 검색 add_contact:w:연락처 추가',
    args: {
      search_contacts: { query: '이름, 전화번호 또는 이메일의 앞부분', max: '최대 개수 (1~10)' },
      add_contact: { name: '이름', phone: '전화번호 (선택)', email: '이메일 (선택)' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async search_contacts(ctx, args) {
        const query = str(args.query, 100)
        if (!query) return invalid('찾을 이름이 필요합니다.')
        const search = (q: string) =>
          g.call<{ results?: { person?: Person }[] }>(ctx, 'read', `${API}/people:searchContacts?${new URLSearchParams({ query: q, readMask: 'names,phoneNumbers,emailAddresses', pageSize: String(int(args.max, 5, 1, 10)) })}`)
        await search('') // Google asks for an empty warm-up request first, or the result may be stale.
        const people = ((await search(query)).results ?? []).map((r) => ({
          name: r.person?.names?.[0]?.displayName ?? '(이름 없음)',
          phone: r.person?.phoneNumbers?.[0]?.value ?? '',
          email: r.person?.emailAddresses?.[0]?.value ?? '',
        }))
        return { ok: true, summary: listSummary(`'${query}' 연락처`, people, (p) => [p.name, p.phone, p.email].filter(Boolean).join(' ')), data: people }
      },
      async add_contact(ctx, args) {
        const name = str(args.name, 100)
        const phone = str(args.phone, 40)
        const email = str(args.email, 200)
        if (!name) return invalid('이름이 필요합니다.')
        if (!phone && !email) return invalid('전화번호나 이메일이 필요합니다.')
        if (email && !EMAIL_RE.test(email)) return invalid('이메일 형식이 올바르지 않습니다.')
        await g.call(ctx, 'write', `${API}/people:createContact`, {
          method: 'POST',
          body: JSON.stringify({ names: [{ givenName: name }], ...(phone ? { phoneNumbers: [{ value: phone }] } : {}), ...(email ? { emailAddresses: [{ value: email }] } : {}) }),
        })
        return { ok: true, summary: `연락처 추가: ${[name, phone, email].filter(Boolean).join(' ')}` }
      },
    },
  })
}
