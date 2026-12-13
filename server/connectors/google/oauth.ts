import { createHash, randomBytes } from 'node:crypto'
import type { TokenSet, TokenStore } from '../tokenStore.js'

/**
 * Google OAuth 2.0 (official web server flow + PKCE), shared by all Google connectors.
 * Env (server only): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
 *   e.g. https://<your-app>.onrender.com/oauth/google/callback or http://localhost:3001/oauth/google/callback
 * The apps panel asks for every Google app at once (router.ts); a single app's connect asks only for what it still lacks.
 */
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const STATE_TTL_MS = 10 * 60 * 1000
const PROVIDER = 'google'

export class GoogleAuthError extends Error {
  code: 'auth_required' | 'not_configured'
  authUrl?: string
  constructor(code: 'auth_required' | 'not_configured', message: string, authUrl?: string) {
    super(message)
    this.code = code
    this.authUrl = authUrl
  }
}

type PendingState = { userId: string; scopes: string[]; verifier: string; expiresAt: number }
type Env = { clientId: string; clientSecret: string; redirectUri: string }

export class GoogleOAuth {
  private states = new Map<string, PendingState>()
  private refreshing = new Map<string, Promise<TokenSet>>()
  private env: Env
  constructor(
    private store: TokenStore,
    env: Partial<Env> = {},
    private fetchFn: typeof fetch = fetch,
  ) {
    this.env = {
      clientId: env.clientId ?? (process.env.GOOGLE_CLIENT_ID || '').trim(),
      clientSecret: env.clientSecret ?? (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
      redirectUri: env.redirectUri ?? (process.env.GOOGLE_REDIRECT_URI || '').trim(),
    }
  }

  get configured() {
    return Boolean(this.env.clientId && this.env.clientSecret && this.env.redirectUri)
  }

  get persistent() {
    return this.store.persistent
  }

  private requireConfig() {
    if (!this.configured)
      throw new GoogleAuthError('not_configured', 'Google 연결 설정이 없습니다. 서버 환경변수 GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI를 등록하세요.')
  }

  /** Consent URL for these scopes. The state is single use, bound to the user, valid 10 minutes. */
  authUrl(userId: string, scopes: string[]): string {
    this.requireConfig()
    const now = Date.now()
    for (const [k, s] of this.states) if (s.expiresAt < now) this.states.delete(k)
    const state = randomBytes(24).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    this.states.set(state, { userId, scopes, verifier, expiresAt: now + STATE_TTL_MS })
    const q = new URLSearchParams({
      client_id: this.env.clientId,
      redirect_uri: this.env.redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline', // refresh token
      prompt: 'consent',
      // No include_granted_scopes: Google would add old grants (YouTube) that can't be combined with drive.file.
      // loginNeeded() already asks again for everything the saved login covers.
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    return `${AUTH_URL}?${q}`
  }

  /** Handles the redirect from Google. Returns the user it was for. */
  async handleCallback(code: string, state: string): Promise<{ userId: string; scopes: string[] }> {
    this.requireConfig()
    const s = this.states.get(state)
    this.states.delete(state)
    if (!s || s.expiresAt < Date.now()) throw new Error('state_invalid')
    const body = new URLSearchParams({
      code,
      client_id: this.env.clientId,
      client_secret: this.env.clientSecret,
      redirect_uri: this.env.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: s.verifier,
    })
    const t = await this.tokenRequest(body)
    const old = await this.store.get(s.userId, PROVIDER)
    const tokens: TokenSet = {
      accessToken: t.access_token,
      refreshToken: t.refresh_token ?? old?.refreshToken,
      expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
      scopes: (t.scope ?? s.scopes.join(' ')).split(/\s+/).filter(Boolean),
    }
    await this.store.set(s.userId, PROVIDER, tokens)
    return { userId: s.userId, scopes: tokens.scopes }
  }

  async grantedScopes(userId: string): Promise<string[]> {
    return (await this.store.get(userId, PROVIDER))?.scopes ?? []
  }

  /** JARVIS permissions whose Google scopes (space separated) were all granted at login. */
  async usable(userId: string, scopes: Record<string, string>): Promise<string[]> {
    if (!this.configured) return []
    const granted = new Set(await this.grantedScopes(userId))
    return Object.keys(scopes).filter((perm) => scopes[perm].split(' ').every((s) => granted.has(s)))
  }

  /** A valid access token that has all `scopes`, refreshing if needed; otherwise GoogleAuthError with a login URL. */
  async accessToken(userId: string, scopes: string[]): Promise<string> {
    this.requireConfig()
    let t = await this.store.get(userId, PROVIDER)
    const missing = scopes.filter((x) => !t?.scopes.includes(x))
    if (!t || missing.length) throw this.loginNeeded(userId, scopes, t)
    if (t.expiresAt - 60_000 < Date.now()) {
      if (!t.refreshToken) throw this.loginNeeded(userId, scopes, t)
      t = await this.refresh(userId, t)
    }
    return t.accessToken
  }

  /** Forget this user's Google tokens (and revoke them at Google). */
  async revoke(userId: string) {
    const t = await this.store.get(userId, PROVIDER)
    await this.store.delete(userId, PROVIDER)
    const token = t?.refreshToken ?? t?.accessToken
    if (token)
      await this.fetchFn('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => undefined)
  }

  private loginNeeded(userId: string, scopes: string[], t: TokenSet | null) {
    // Keep scopes already granted so one login covers every Google app in use.
    const all = [...new Set([...(t?.scopes ?? []), ...scopes])]
    return new GoogleAuthError('auth_required', 'Google 로그인과 권한 승인이 필요합니다.', this.authUrl(userId, all))
  }

  private refresh(userId: string, t: TokenSet): Promise<TokenSet> {
    let p = this.refreshing.get(userId)
    if (!p) {
      p = (async () => {
        try {
          const r = await this.tokenRequest(
            new URLSearchParams({ client_id: this.env.clientId, client_secret: this.env.clientSecret, refresh_token: t.refreshToken!, grant_type: 'refresh_token' }),
          )
          const next: TokenSet = {
            accessToken: r.access_token,
            refreshToken: r.refresh_token ?? t.refreshToken,
            expiresAt: Date.now() + (r.expires_in ?? 3600) * 1000,
            scopes: r.scope ? r.scope.split(/\s+/) : t.scopes,
          }
          await this.store.set(userId, PROVIDER, next)
          return next
        } catch (err) {
          if (err instanceof Error && /invalid_grant/.test(err.message)) {
            // Revoked, or expired (Testing-mode apps: refresh tokens last 7 days).
            await this.store.delete(userId, PROVIDER)
            throw this.loginNeeded(userId, t.scopes, null)
          }
          throw err
        } finally {
          this.refreshing.delete(userId)
        }
      })()
      this.refreshing.set(userId, p)
    }
    return p
  }

  private async tokenRequest(body: URLSearchParams): Promise<{ access_token: string; refresh_token?: string; expires_in?: number; scope?: string }> {
    const res = await this.fetchFn(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string }
    if (!res.ok || !json.access_token) throw new Error(`google token ${res.status}: ${json.error ?? ''} ${json.error_description ?? ''}`.trim())
    return json as { access_token: string }
  }
}
