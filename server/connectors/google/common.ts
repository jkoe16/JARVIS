import type { Args, ConnectResult, ConnectorContext, ExecResult } from '../types.js'
import { fetchJson, str } from '../rest.js'
import { GoogleAuthError, type GoogleOAuth } from './oauth.js'

/**
 * Shared plumbing for Google connectors built with defineConnector():
 * JARVIS permission (read/write/dangerous) -> Google OAuth scopes (space separated), token lookup, authorized JSON calls.
 * All Google apps share one GoogleOAuth instance, so one Google login covers them all.
 */
export function googleClient(oauth: GoogleOAuth, scopes: Record<string, string>, fetchFn: typeof fetch) {
  const split = (perm: string) => (scopes[perm] ?? '').split(' ').filter(Boolean)
  const scopesFor = (granted: Iterable<string>) => {
    const s = [...new Set([...granted].flatMap(split))]
    return s.length ? s : split('read')
  }
  return {
    available: (userId: string) => oauth.usable(userId, scopes),
    async connect(ctx: ConnectorContext): Promise<ConnectResult> {
      await oauth.accessToken(ctx.userId, scopesFor(ctx.grantedScopes))
      return { ok: true }
    },
    async call<T>(ctx: ConnectorContext, perm: string, url: string, init: RequestInit = {}): Promise<T> {
      const token = await oauth.accessToken(ctx.userId, split(perm))
      return fetchJson<T>(fetchFn, url, {
        ...init,
        signal: ctx.signal,
        headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) },
      })
    },
  }
}
export type GoogleClient = ReturnType<typeof googleClient>

/** GoogleAuthError -> connector result (login URL or missing env). */
export function googleAuthError(err: unknown): ExecResult | null {
  return err instanceof GoogleAuthError ? { ok: false, error: err.message, code: err.code, authUrl: err.authUrl } : null
}

export const DRIVE_METADATA = 'https://www.googleapis.com/auth/drive.metadata.readonly'
const ID_RE = /^[A-Za-z0-9_-]{20,200}$/

/**
 * A Docs/Sheets/Slides file id from args.id (an id or a docs.google.com link) or args.query (name search in Drive;
 * needs drive.metadata.readonly in the permission's scopes). Exactly one match, otherwise a Korean error string.
 */
export async function findGoogleFile(g: GoogleClient, ctx: ConnectorContext, perm: string, args: Args, mimeType: string, kind: string): Promise<{ id: string; name?: string } | string> {
  const raw = str(args.id, 500)
  if (raw) {
    const id = /\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw
    return ID_RE.test(id) ? { id } : `${kind} 링크나 ID 형식이 올바르지 않습니다.`
  }
  const query = str(args.query, 200)
  if (!query) return `${kind} 이름이나 링크가 필요합니다.`
  const q = new URLSearchParams({
    q: `name contains '${query.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and mimeType = '${mimeType}' and trashed = false`,
    pageSize: '5',
    fields: 'files(id,name)',
    orderBy: 'modifiedTime desc',
  })
  const files = (await g.call<{ files?: { id: string; name: string }[] }>(ctx, perm, `https://www.googleapis.com/drive/v3/files?${q}`)).files ?? []
  if (!files.length) return `'${query}' 이름의 ${kind}가 없습니다.`
  const exact = files.filter((f) => f.name === query)
  if (files.length > 1 && exact.length !== 1) return `'${query}'에 맞는 ${kind}가 여러 개입니다 (${files.map((f) => f.name).join(', ')}). 이름을 더 정확히 말해 주세요.`
  return exact.length === 1 ? exact[0] : files[0]
}
