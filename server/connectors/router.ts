import { Router, type NextFunction, type Request, type Response } from 'express'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAutoConnect } from './auto.js'
import { catalogConnectors } from './catalog.js'
import { CALENDAR_SCOPES, calendarConnector } from './google/calendar.js'
import { CONTACTS_SCOPES, contactsConnector } from './google/contacts.js'
import { DOCS_SCOPES, docsConnector } from './google/docs.js'
import { DRIVE_SCOPES, driveConnector } from './google/drive.js'
import { GMAIL_SCOPES, gmailConnector } from './google/gmail.js'
import { GoogleOAuth } from './google/oauth.js'
import { SHEETS_SCOPES, sheetsConnector } from './google/sheets.js'
import { SLIDES_SCOPES, slidesConnector } from './google/slides.js'
import { TASKS_SCOPES, tasksConnector } from './google/tasks.js'
import { youtubeConnector } from './google/youtube.js'
import { KakaoOAuth, kakaoConnector } from './kakao/kakao.js'
import { ConnectorManager } from './manager.js'
import { mockConnector } from './mock.js'
import { tavilyConnector } from './search/tavily.js'
import { memoryTokenStore, supabaseTokenStore, tokenSecret } from './tokenStore.js'
import type { ConnectorMode, Platform } from './types.js'

/** One Google login asks for everything the Google apps can use; sending and deleting still need approval every time. */
const GOOGLE_SCOPES = [...new Set([GMAIL_SCOPES, CALENDAR_SCOPES, DRIVE_SCOPES, DOCS_SCOPES, SHEETS_SCOPES, SLIDES_SCOPES, CONTACTS_SCOPES, TASKS_SCOPES].flatMap((s) => Object.values(s).flatMap((x) => x.split(' '))))]
const LOCK_FIRST = '서버에 접근 잠금이 없어 개인 계정을 연결할 수 없습니다. 서버 환경변수 APP_ACCESS_TOKEN을 먼저 설정하세요.'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const page = (title: string, text: string) =>
  `<!DOCTYPE html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>JARVIS</title>` +
  `<body style="font-family:sans-serif;background:#0b1220;color:#cfe8ff;display:grid;place-items:center;height:100vh;margin:0">` +
  `<div style="text-align:center"><h2>${esc(title)}</h2><p>${esc(text)}</p></div></body></html>`

/**
 * /api/connectors routes (router): mounted after the existing /api access-token check, so res.locals.userId is set.
 * /oauth/... routes (publicRouter): the browser comes back from Google or Kakao here without the app token;
 * the single-use OAuth state identifies the user.
 * Set CONNECTORS_MOCK=0 to hide the mock test app.
 * openToPublic: the server is on the internet without an access token. Anyone could then read a connected
 * mailbox, so apps that hold a personal login (OAuth) are refused until a token is set.
 */
export function createConnectors(opts: { db?: SupabaseClient | null; openToPublic?: boolean } = {}) {
  const manager = new ConnectorManager()
  for (const c of catalogConnectors()) manager.register(c)
  if (process.env.CONNECTORS_MOCK !== '0') manager.register(mockConnector())

  // Logins are saved (encrypted) in Supabase when it is set up (005_connector_tokens.sql); otherwise memory only.
  const secret = tokenSecret()
  const tokens = opts.db && secret ? supabaseTokenStore(opts.db, secret) : memoryTokenStore()
  const google = new GoogleOAuth(tokens)
  // One Google login covers every Google app: GoogleOAuth asks for the scopes already granted plus the new ones.
  manager.register(gmailConnector(google), { replace: true })
  manager.register(calendarConnector(google), { replace: true })
  manager.register(driveConnector(google), { replace: true })
  manager.register(docsConnector(google), { replace: true })
  manager.register(sheetsConnector(google), { replace: true })
  manager.register(slidesConnector(google), { replace: true })
  manager.register(contactsConnector(google), { replace: true })
  manager.register(tasksConnector(google), { replace: true })
  manager.register(youtubeConnector(), { replace: true })
  const kakao = new KakaoOAuth(tokens)
  manager.register(kakaoConnector(kakao), { replace: true })
  // API-key apps: keys come from server env (no login).
  // Naver search is left out on purpose: its terms forbid giving results to an AI and keeping them (docs/connectors-naver.md).
  manager.register(tavilyConnector())

  const auto = createAutoConnect(manager, tokens, { blockLogins: opts.openToPublic })
  /** Mount before every route that lists or runs apps. */
  const autoConnect = async (_req: Request, res: Response, next: NextFunction) => {
    await auto.sync(res.locals.userId).catch((err) => console.error('[connectors] auto-connect', err))
    next()
  }

  const publicRouter = Router()
  const callback = (id: string, name: string, login: { handleCallback(code: string, state: string): Promise<unknown> }) =>
    publicRouter.get(`/oauth/${id}/callback`, async (req, res) => {
      res.set('Cache-Control', 'no-store')
      const q = req.query
      if (typeof q.error === 'string') return void res.status(400).send(page('연결 취소', `${name} 승인이 완료되지 않았습니다 (${q.error}).`))
      if (typeof q.code !== 'string' || typeof q.state !== 'string') return void res.status(400).send(page('잘못된 요청', '인증 정보가 없습니다.'))
      try {
        await login.handleCallback(q.code, q.state)
        res.send(page(`${name} 연결 완료`, `이 창을 닫고 JARVIS로 돌아가세요. ${name} 앱이 자동으로 연결됩니다.`))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[oauth:${id}]`, msg)
        res.status(400).send(page('연결 실패', msg === 'state_invalid' ? '승인 링크가 만료되었거나 이미 사용되었습니다. 다시 연결하세요.' : `${name} 토큰 발급에 실패했습니다. 서버 로그를 확인하세요.`))
      }
    })
  callback('google', 'Google', google)
  callback('kakao', '카카오', kakao)

  const router = Router()
  const uid = (res: Response): string => res.locals.userId
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 20) : undefined)
  const statusFor = (code: string) =>
    code === 'not_found' ? 404 : code === 'permission_denied' ? 403 : code === 'not_connected' || code === 'agent_offline' ? 409 : code === 'not_supported' ? 501 : 400
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
    try {
      const body = await fn(req, res)
      if (!res.headersSent) res.json(body)
    } catch (err) {
      console.error('[connectors]', err)
      if (!res.headersSent) res.status(500).json({ error: '앱 연결 처리 중 오류가 발생했습니다.' })
    }
  }
  const outcome = (res: Response, out: Awaited<ReturnType<ConnectorManager['execute']>>) => {
    if (out.status === 'rejected') res.status(statusFor(out.code))
    return out
  }

  router.get(
    '/connectors',
    wrap((req, res) => {
      const q = req.query
      const connectors = manager.list(uid(res), {
        category: typeof q.category === 'string' ? q.category : undefined,
        platform: typeof q.platform === 'string' ? (q.platform as Platform) : undefined,
        mode: typeof q.mode === 'string' ? (q.mode as ConnectorMode) : undefined,
      })
      return { connectors }
    }),
  )
  router.get(
    '/connectors/status',
    wrap(async (_req, res) => {
      const granted = await google.grantedScopes(uid(res))
      return {
        google: {
          configured: google.configured,
          loggedIn: granted.length > 0,
          complete: GOOGLE_SCOPES.every((s) => granted.includes(s)),
          tokenStorage: tokens.persistent ? 'supabase' : 'memory',
        },
        kakao: { configured: kakao.configured, loggedIn: await kakao.ready(uid(res)) },
        openToPublic: Boolean(opts.openToPublic),
      }
    }),
  )
  router.post(
    '/connectors/google/login',
    wrap((_req, res) => {
      if (opts.openToPublic) return void res.status(403).json({ error: LOCK_FIRST })
      if (!google.configured) return void res.status(400).json({ error: 'Google 연결 설정이 없습니다 (docs/connectors-google.md).' })
      return { authUrl: google.authUrl(uid(res), GOOGLE_SCOPES) }
    }),
  )
  router.post(
    '/connectors/google/logout',
    wrap(async (_req, res) => {
      await google.revoke(uid(res))
      return { ok: true }
    }),
  )
  router.post(
    '/connectors/kakao/login',
    wrap((_req, res) => {
      if (opts.openToPublic) return void res.status(403).json({ error: LOCK_FIRST })
      if (!kakao.configured) return void res.status(400).json({ error: '카카오 연결 설정이 없습니다 (docs/connectors-kakao.md).' })
      return { authUrl: kakao.authUrl(uid(res)) }
    }),
  )
  router.post(
    '/connectors/kakao/logout',
    wrap(async (_req, res) => {
      await kakao.logout(uid(res))
      return { ok: true }
    }),
  )
  router.get(
    '/connectors/history',
    wrap((req, res) => ({ history: manager.history(uid(res), Number(req.query.limit) || 50) })),
  )
  router.get(
    '/connectors/select',
    wrap((req, res) => ({ candidates: manager.select(uid(res), typeof req.query.q === 'string' ? req.query.q.slice(0, 500) : '') })),
  )
  router.post(
    '/connectors/execute',
    wrap(async (req, res) => {
      const steps = req.body?.steps
      return outcome(res, await manager.execute(uid(res), Array.isArray(steps) ? steps : req.body))
    }),
  )
  router.post(
    '/connectors/calls/:callId/approve',
    wrap(async (req, res) => outcome(res, await manager.approve(uid(res), String(req.params.callId)))),
  )
  router.post(
    '/connectors/calls/:callId/cancel',
    wrap((req, res) => {
      if (!manager.cancel(uid(res), String(req.params.callId))) return void res.status(404).json({ error: '승인 대기 중인 작업이 없습니다.' })
      return { ok: true }
    }),
  )
  router.get(
    '/connectors/:id',
    wrap((req, res) => {
      const c = manager.get(uid(res), String(req.params.id))
      if (!c) return void res.status(404).json({ error: '등록되지 않은 앱입니다.' })
      return { connector: c }
    }),
  )
  router.post(
    '/connectors/:id/connect',
    wrap(async (req, res) => {
      if (opts.openToPublic && manager.get(uid(res), String(req.params.id))?.auth === 'oauth')
        return void res.status(403).json({ ok: false, code: 'permission_denied', error: LOCK_FIRST })
      const id = String(req.params.id)
      const scopes = strs(req.body?.scopes)
      const out = await manager.connect(uid(res), id, scopes)
      // Also after auth_required: the login that follows then turns on exactly what was picked.
      if (scopes && (out.ok || out.code === 'auth_required')) await auto.choose(uid(res), id, scopes)
      // auth_required is an expected step (open authUrl), not an error: 200 with ok:false.
      if (!out.ok && out.code !== 'auth_required') res.status(statusFor(out.code))
      return out
    }),
  )
  router.post(
    '/connectors/:id/disconnect',
    wrap(async (req, res) => {
      const out = await manager.disconnect(uid(res), String(req.params.id))
      if (!out.ok) res.status(statusFor(out.code))
      else await auto.turnOff(uid(res), String(req.params.id))
      return out
    }),
  )
  router.post(
    '/connectors/:id/permissions',
    wrap(async (req, res) => {
      const out = manager.setPermissions(uid(res), String(req.params.id), { grant: strs(req.body?.grant), revoke: strs(req.body?.revoke) })
      if (!out.ok) res.status(statusFor(out.code))
      else await auto.choose(uid(res), String(req.params.id), out.connector.grantedScopes)
      return out
    }),
  )

  return { manager, router, publicRouter, autoConnect }
}
