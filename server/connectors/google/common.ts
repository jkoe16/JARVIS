import type { ConnectResult, ConnectorContext, ExecResult } from '../types.js'
import { fetchJson } from '../rest.js'
import { GoogleAuthError, type GoogleOAuth } from './oauth.js'

/**
 * Shared plumbing for Google connectors built with defineConnector():
 * JARVIS permission (read/write/dangerous) -> Google OAuth scope, token lookup, authorized JSON calls.
 * All Google apps share one GoogleOAuth instance, so one Google login covers them all.
 */
export function googleClient(oauth: GoogleOAuth, scopes: Record<string, string>, fetchFn: typeof fetch) {
  const scopesFor = (granted: Iterable<string>) => {
    const s = [...new Set([...granted].map((x) => scopes[x]).filter(Boolean))]
    return s.length ? s : [scopes.read ?? Object.values(scopes)[0]]
  }
  return {
    async connect(ctx: ConnectorContext): Promise<ConnectResult> {
      await oauth.accessToken(ctx.userId, scopesFor(ctx.grantedScopes))
      return { ok: true }
    },
    async call<T>(ctx: ConnectorContext, scope: string, url: string, init: RequestInit = {}): Promise<T> {
      const token = await oauth.accessToken(ctx.userId, [scopes[scope]])
      return fetchJson<T>(fetchFn, url, {
        ...init,
        signal: ctx.signal,
        headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) },
      })
    },
  }
}

/** GoogleAuthError -> connector result (login URL or missing env). */
export function googleAuthError(err: unknown): ExecResult | null {
  return err instanceof GoogleAuthError ? { ok: false, error: err.message, code: err.code, authUrl: err.authUrl } : null
}
