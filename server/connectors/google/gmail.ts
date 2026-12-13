import { parseCaps } from '../catalog.js'
import type { AppConnector, Args, Capability, ConnectorContext, ExecResult } from '../types.js'
import { GoogleAuthError, type GoogleOAuth } from './oauth.js'

/**
 * Gmail connector (real, official Gmail REST API v1, free quota).
 * Least privilege, per JARVIS permission:
 *   read      -> gmail.readonly (search, read)
 *   write     -> gmail.compose  (create drafts)
 *   dangerous -> gmail.send     (send; always needs the user's approval in ConnectorManager)
 */
const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
export const GMAIL_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/gmail.readonly',
  write: 'https://www.googleapis.com/auth/gmail.compose',
  dangerous: 'https://www.googleapis.com/auth/gmail.send',
}
const MAX_RESULTS = 20
const MAX_BODY = 4000
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/

type Header = { name: string; value: string }
type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: Header[] }
type Message = { id: string; threadId: string; snippet?: string; labelIds?: string[]; payload?: Part }

class GmailError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const header = (m: Message, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const fromB64url = (s: string) => Buffer.from(s, 'base64url').toString('utf8')

/** Plain-text body: text/plain part first, else text/html with tags removed. */
export function bodyText(p: Part | undefined): string {
  const find = (part: Part | undefined, type: string): string | null => {
    if (!part) return null
    if (part.mimeType === type && part.body?.data) return fromB64url(part.body.data)
    for (const c of part.parts ?? []) {
      const r = find(c, type)
      if (r) return r
    }
    return null
  }
  const plain = find(p, 'text/plain')
  if (plain) return plain
  const html = find(p, 'text/html')
  return html ? html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : ''
}

/** RFC 2822 message, base64url. Rejects header injection; non-ASCII subject is RFC 2047 encoded. */
export function buildRaw(to: string, subject: string, body: string): string {
  const lines = [
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body, 'utf8').toString('base64'),
  ]
  return b64url(lines.join('\r\n'))
}

function compose(args: Args): { ok: true; to: string; subject: string; body: string } | { ok: false; error: string } {
  const to = str(args.to, 320)
  const subject = str(args.subject, 200)
  const body = typeof args.body === 'string' ? args.body.slice(0, 20_000) : ''
  const recipients = to.split(',').map((x) => x.trim()).filter(Boolean)
  if (!recipients.length || recipients.length > 10 || !recipients.every((r) => EMAIL_RE.test(r))) return { ok: false, error: '받는 사람 이메일 주소가 올바르지 않습니다.' }
  if (/[\r\n]/.test(to) || /[\r\n]/.test(subject)) return { ok: false, error: '주소나 제목에 줄바꿈을 넣을 수 없습니다.' }
  if (!subject && !body.trim()) return { ok: false, error: '제목이나 내용이 필요합니다.' }
  return { ok: true, to: recipients.join(', '), subject, body }
}

export function gmailConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const scopesFor = (granted: Iterable<string>) => {
    const s = [...new Set([...granted].map((x) => GMAIL_SCOPES[x]).filter(Boolean))]
    return s.length ? s : [GMAIL_SCOPES.read]
  }

  async function call<T>(ctx: ConnectorContext, scope: string, path: string, init: RequestInit = {}): Promise<T> {
    const token = await oauth.accessToken(ctx.userId, [GMAIL_SCOPES[scope]])
    const res = await fetchFn(`${API}${path}`, {
      ...init,
      signal: ctx.signal,
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new GmailError(res.status, text.slice(0, 300))
    }
    return (await res.json()) as T
  }

  async function search(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const query = str(args.query, 500)
    const max = Math.min(Math.max(Number(args.max) || 10, 1), MAX_RESULTS)
    const q = new URLSearchParams({ maxResults: String(max) })
    if (query) q.set('q', query)
    const list = await call<{ messages?: { id: string }[] }>(ctx, 'read', `/messages?${q}`)
    const meta = new URLSearchParams([['format', 'metadata'], ['metadataHeaders', 'From'], ['metadataHeaders', 'Subject'], ['metadataHeaders', 'Date']])
    const messages = await Promise.all(
      (list.messages ?? []).map(async ({ id }) => {
        const m = await call<Message>(ctx, 'read', `/messages/${encodeURIComponent(id)}?${meta}`)
        return { id: m.id, from: header(m, 'From'), subject: header(m, 'Subject'), date: header(m, 'Date'), snippet: m.snippet ?? '', unread: m.labelIds?.includes('UNREAD') ?? false }
      }),
    )
    const head = query ? `'${query}' 검색 결과` : '최근 메일'
    return { ok: true, summary: messages.length ? `${head} ${messages.length}개` : `${head}: 없음`, data: messages }
  }

  async function read(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    let id = str(args.id, 100)
    const query = str(args.query, 500)
    if (!id && query) {
      // "Read the latest mail from X": the newest message matching the search.
      const list = await call<{ messages?: { id: string }[] }>(ctx, 'read', `/messages?${new URLSearchParams({ maxResults: '1', q: query })}`)
      id = list.messages?.[0]?.id ?? ''
      if (!id) return { ok: false, error: `'${query}'에 맞는 메일이 없습니다.`, code: 'not_found' }
    }
    if (!/^[0-9a-zA-Z]+$/.test(id)) return { ok: false, error: '메일 ID나 검색어가 필요합니다.', code: 'invalid_args' }
    const m = await call<Message>(ctx, 'read', `/messages/${id}?format=full`)
    const body = bodyText(m.payload)
    const data = { id: m.id, from: header(m, 'From'), to: header(m, 'To'), subject: header(m, 'Subject'), date: header(m, 'Date'), body: body.slice(0, MAX_BODY), truncated: body.length > MAX_BODY }
    return { ok: true, summary: `메일: ${data.subject || '(제목 없음)'} - ${data.from}`, data }
  }

  async function draft(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const c = compose(args)
    if (!c.ok) return { ok: false, error: c.error, code: 'invalid_args' }
    const d = await call<{ id: string; message: { id: string } }>(ctx, 'write', '/drafts', { method: 'POST', body: JSON.stringify({ message: { raw: buildRaw(c.to, c.subject, c.body) } }) })
    return { ok: true, summary: `임시보관함에 초안 저장: ${c.subject || '(제목 없음)'} → ${c.to}`, data: { draftId: d.id } }
  }

  async function send(ctx: ConnectorContext, args: Args): Promise<ExecResult> {
    const c = compose(args)
    if (!c.ok) return { ok: false, error: c.error, code: 'invalid_args' }
    const m = await call<{ id: string }>(ctx, 'dangerous', '/messages/send', { method: 'POST', body: JSON.stringify({ raw: buildRaw(c.to, c.subject, c.body) }) })
    return { ok: true, summary: `메일 발송 완료: ${c.subject || '(제목 없음)'} → ${c.to}`, data: { messageId: m.id } }
  }

  const handlers: Record<string, (ctx: ConnectorContext, args: Args) => Promise<ExecResult>> = {
    search_mail: search,
    read_mail: read,
    draft_mail: draft,
    send_mail: send,
  }

  return {
    info: {
      id: 'gmail',
      name: 'Gmail',
      category: 'google',
      platforms: ['web', 'android'],
      mode: 'real',
      auth: 'oauth',
      keywords: ['gmail', '지메일', '구글메일', '메일', '이메일'],
      description: 'Gmail 공식 API. 발송은 항상 승인 후 실행합니다.',
      capabilities: parseCaps('search_mail:r:메일 검색 read_mail:r:메일 읽기 draft_mail:w:임시보관 작성 send_mail:d:메일 발송').map((c): Capability => ({
        ...c,
        args:
          c.name === 'search_mail'
            ? { query: 'Gmail 검색어 (예: from:a@b.com is:unread)', max: `최대 개수 (1~${MAX_RESULTS})` }
            : c.name === 'read_mail'
              ? { query: 'Gmail 검색어 (가장 최근 1개를 읽음)', id: '메일 ID (선택)' }
              : { to: '받는 사람 이메일 (쉼표로 여러 명)', subject: '제목', body: '본문' },
      })),
    },
    available: (userId) => oauth.usable(userId, GMAIL_SCOPES),
    async connect(ctx) {
      try {
        await oauth.accessToken(ctx.userId, scopesFor(ctx.grantedScopes))
        return { ok: true }
      } catch (err) {
        if (err instanceof GoogleAuthError) return { ok: false, error: err.message, code: err.code, authUrl: err.authUrl }
        throw err
      }
    },
    async execute(ctx, capability, args) {
      const h = handlers[capability]
      if (!h) return { ok: false, error: '지원하지 않는 기능입니다.', code: 'not_supported' }
      try {
        return await h(ctx, args)
      } catch (err) {
        if (err instanceof GoogleAuthError) return { ok: false, error: err.message, code: err.code, authUrl: err.authUrl }
        if (err instanceof GmailError) {
          console.error(`[gmail] ${capability} ${err.status} ${err.message}`)
          if (err.status === 429 || /rateLimitExceeded|quotaExceeded/i.test(err.message)) return { ok: false, error: 'Gmail 무료 사용 한도를 넘었습니다. 잠시 후 다시 시도하세요.', code: 'quota_exceeded' }
          if (err.status === 401) return { ok: false, error: 'Google 인증이 만료되었습니다. 다시 연결하세요.', code: 'auth_required' }
          if (err.status === 403) return { ok: false, error: 'Gmail 권한이 없거나 Gmail API가 활성화되지 않았습니다.', code: 'permission_denied' }
          if (err.status === 404) return { ok: false, error: '메일을 찾을 수 없습니다.', code: 'not_found' }
          return { ok: false, error: `Gmail 오류 (${err.status})`, code: 'failed' }
        }
        throw err
      }
    },
  }
}
