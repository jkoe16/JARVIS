import { randomBytes } from 'node:crypto'
import { ApiError, AuthRequiredError, defineConnector, fetchJson, invalid, NotConfiguredError, str } from '../rest.js'
import type { TokenSet, TokenStore } from '../tokenStore.js'
import type { AppConnector } from '../types.js'

/**
 * KakaoTalk: send a message to the user's own "chat with me" (official Kakao Login + Message API).
 * Free, no review and no business app. Sending to friends needs both, so it is not offered.
 * Env (server only): KAKAO_REST_API_KEY, KAKAO_CLIENT_SECRET, optional KAKAO_REDIRECT_URI
 *   (default: <RENDER_EXTERNAL_URL>/oauth/kakao/callback).
 */
const SCOPE = 'talk_message'
const PROVIDER = 'kakao'
const STATE_TTL_MS = 10 * 60 * 1000
const NOT_CONFIGURED = '카카오 연결 설정이 없습니다. 서버 환경변수 KAKAO_REST_API_KEY, KAKAO_CLIENT_SECRET을 등록하세요 (docs/connectors-kakao.md).'
/** Kakao's limit for one text message; longer texts go out in parts. */
const PART = 200
const MAX_TEXT = 1000

type Env = Record<string, string | undefined>
type TokenResponse = { access_token: string; refresh_token?: string; expires_in?: number; scope?: string }

export class KakaoOAuth {
  private states = new Map<string, { userId: string; expiresAt: number }>()
  private refreshing = new Map<string, Promise<TokenSet>>()
  constructor(
    private store: TokenStore,
    private env: Env = process.env,
    private fetchFn: typeof fetch = fetch,
  ) {}

  private get key() {
    return (this.env.KAKAO_REST_API_KEY ?? '').trim()
  }
  get redirectUri() {
    const host = (this.env.RENDER_EXTERNAL_URL ?? '').trim()
    return (this.env.KAKAO_REDIRECT_URI ?? '').trim() || (host ? `${host}/oauth/kakao/callback` : '')
  }
  get configured() {
    return Boolean(this.key && this.redirectUri)
  }

  /** Login page. The state is single use, bound to the user, valid 10 minutes. */
  authUrl(userId: string): string {
    if (!this.configured) throw new NotConfiguredError(NOT_CONFIGURED)
    const now = Date.now()
    for (const [k, s] of this.states) if (s.expiresAt < now) this.states.delete(k)
    const state = randomBytes(24).toString('base64url')
    this.states.set(state, { userId, expiresAt: now + STATE_TTL_MS })
    return `https://kauth.kakao.com/oauth/authorize?${new URLSearchParams({ client_id: this.key, redirect_uri: this.redirectUri, response_type: 'code', scope: SCOPE, state })}`
  }

  async handleCallback(code: string, state: string): Promise<void> {
    const s = this.states.get(state)
    this.states.delete(state)
    if (!s || s.expiresAt < Date.now()) throw new Error('state_invalid')
    const t = await this.token({ grant_type: 'authorization_code', redirect_uri: this.redirectUri, code })
    await this.store.set(s.userId, PROVIDER, { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: expiry(t), scopes: (t.scope ?? '').split(/\s+/).filter(Boolean) })
  }

  /** The user is logged in and agreed to messages. */
  async ready(userId: string): Promise<boolean> {
    return this.configured && Boolean((await this.store.get(userId, PROVIDER))?.scopes.includes(SCOPE))
  }

  async accessToken(userId: string): Promise<string> {
    const t = await this.store.get(userId, PROVIDER)
    if (!t?.scopes.includes(SCOPE)) throw this.loginNeeded(userId)
    if (t.expiresAt - 60_000 > Date.now()) return t.accessToken
    if (!t.refreshToken) throw this.loginNeeded(userId)
    let p = this.refreshing.get(userId)
    if (!p) {
      p = this.refresh(userId, t).finally(() => this.refreshing.delete(userId))
      this.refreshing.set(userId, p)
    }
    return (await p).accessToken
  }

  /** Forget the login here and at Kakao. */
  async logout(userId: string): Promise<void> {
    const token = await this.accessToken(userId).catch(() => null)
    await this.store.delete(userId, PROVIDER)
    if (token) await this.fetchFn('https://kapi.kakao.com/v1/user/unlink', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined)
  }

  private loginNeeded(userId: string) {
    return new AuthRequiredError('카카오 로그인과 메시지 전송 동의가 필요합니다.', this.authUrl(userId))
  }

  private async refresh(userId: string, t: TokenSet): Promise<TokenSet> {
    try {
      const r = await this.token({ grant_type: 'refresh_token', refresh_token: t.refreshToken! })
      // Kakao sends a new refresh token only in the old one's last month.
      const next: TokenSet = { accessToken: r.access_token, refreshToken: r.refresh_token ?? t.refreshToken, expiresAt: expiry(r), scopes: t.scopes }
      await this.store.set(userId, PROVIDER, next)
      return next
    } catch (err) {
      if (!(err instanceof Error && /invalid_grant/.test(err.message))) throw err
      await this.store.delete(userId, PROVIDER)
      throw this.loginNeeded(userId)
    }
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    const secret = (this.env.KAKAO_CLIENT_SECRET ?? '').trim()
    const r = await fetchJson<TokenResponse>(this.fetchFn, 'https://kauth.kakao.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({ client_id: this.key, ...(secret ? { client_secret: secret } : {}), ...params }),
    })
    if (!r.access_token) throw new Error('kakao token: no access_token')
    return r
  }
}

const expiry = (t: TokenResponse) => Date.now() + (t.expires_in ?? 21599) * 1000

/** Cuts a text into parts of at most PART characters without splitting an emoji. */
function parts(text: string): string[] {
  const out = ['']
  for (const ch of text) {
    if (out[out.length - 1].length + ch.length > PART) out.push('')
    out[out.length - 1] += ch
  }
  return out
}

export function kakaoConnector(oauth: KakaoOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  return defineConnector({
    id: 'kakaotalk',
    name: '카카오톡',
    category: 'messenger',
    platforms: ['web', 'windows', 'android'],
    auth: 'oauth',
    keywords: ['카카오톡', '카톡', '카카오'],
    description: "카카오톡 '나와의 채팅'으로 메시지를 보냅니다. 보내기 전에 항상 승인을 받습니다. 친구에게 보내기는 카카오 심사가 필요해 지원하지 않습니다.",
    caps: 'send_to_me:d:나에게 보내기',
    args: { send_to_me: { text: `보낼 내용 (${MAX_TEXT}자까지)` } },
    configured: () => (oauth.configured ? null : NOT_CONFIGURED),
    available: async (userId) => ((await oauth.ready(userId)) ? ['dangerous'] : []),
    async connect(ctx) {
      await oauth.accessToken(ctx.userId)
      return { ok: true }
    },
    handlers: {
      async send_to_me(ctx, args) {
        const text = str(args.text, MAX_TEXT + 1)
        if (!text) return invalid('보낼 내용이 필요합니다.')
        if (text.length > MAX_TEXT) return invalid(`카카오톡 메시지는 ${MAX_TEXT}자까지 보낼 수 있습니다.`)
        const token = await oauth.accessToken(ctx.userId)
        const home = new URL(oauth.redirectUri).origin
        const all = parts(text)
        for (const [i, part] of all.entries()) {
          try {
            await fetchJson(fetchFn, 'https://kapi.kakao.com/v2/api/talk/memo/default/send', {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
              body: new URLSearchParams({ template_object: JSON.stringify({ object_type: 'text', text: part, link: { web_url: home, mobile_web_url: home } }) }),
              signal: ctx.signal,
            })
          } catch (err) {
            if (!i) throw err
            return { ok: false, error: `카카오톡 메시지 ${all.length}개 중 ${i}개만 보냈습니다${err instanceof ApiError ? ` (오류 ${err.status})` : ''}.`, code: 'failed' }
          }
        }
        return { ok: true, summary: `카카오톡 나와의 채팅으로 보냈습니다${all.length > 1 ? ` (${all.length}개로 나눔)` : ''}.` }
      },
    },
  })
}
