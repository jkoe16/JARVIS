import { parseCaps } from './catalog.js'
import type { AppConnector, Args, AuthKind, Capability, Category, ConnectorContext, ExecResult, Platform } from './types.js'

/**
 * Small helpers shared by the HTTP API connectors (Google Drive, Notion, Slack...):
 * one JSON fetch that throws ApiError on HTTP errors, one error mapper (quota -> stop, no retries),
 * and defineConnector() that builds an AppConnector from a capability spec and handlers.
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Thrown by a handler when the server env vars for this app are missing. */
export class NotConfiguredError extends Error {}

/** Thrown by an OAuth client when the user has to log in (again). */
export class AuthRequiredError extends Error {
  constructor(
    message: string,
    public authUrl?: string,
  ) {
    super(message)
  }
}

export const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
export const int = (v: unknown, def: number, min: number, max: number) => Math.min(Math.max(Math.trunc(Number(v)) || def, min), max)
export const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/

/** fetch + JSON. Non-2xx throws ApiError(status, body excerpt). Empty bodies (204) return {}. */
export async function fetchJson<T>(fetchFn: typeof fetch, url: string, init: RequestInit & { signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetchFn(url, init)
  const text = await res.text().catch(() => '')
  if (!res.ok) throw new ApiError(res.status, text.slice(0, 300))
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ApiError(res.status, 'invalid JSON')
  }
}

/** Shared error mapping. Quota and rate limits stop and tell the user: no automatic retries. */
export function apiErrorResult(app: string, err: ApiError): ExecResult {
  if (err.status === 429 || /rateLimitExceeded|quotaExceeded|usageLimits|rate.?limit|too many requests/i.test(err.message))
    return { ok: false, error: `${app} 무료 사용 한도(또는 호출 제한)를 넘었습니다. 잠시 후 다시 시도하세요.`, code: 'quota_exceeded' }
  if (err.status === 401) return { ok: false, error: `${app} 인증이 만료되었거나 키가 올바르지 않습니다. 다시 연결하거나 키를 확인하세요.`, code: 'auth_required' }
  if (err.status === 403) return { ok: false, error: `${app} 권한이 없거나 API가 활성화되지 않았습니다.`, code: 'permission_denied' }
  if (err.status === 404 || err.status === 410) return { ok: false, error: `${app}에서 대상을 찾을 수 없습니다.`, code: 'not_found' }
  if (err.status === 400 || err.status === 422) return { ok: false, error: `${app}이(가) 요청을 거부했습니다 (입력값 확인 필요).`, code: 'invalid_args' }
  return { ok: false, error: `${app} 오류 (${err.status})`, code: 'failed' }
}

export type Handler = (ctx: ConnectorContext, args: Args) => Promise<ExecResult>

export type ConnectorSpec = {
  id: string
  name: string
  category: Category
  platforms: Platform[]
  auth: AuthKind
  keywords: string[]
  description: string
  /** 'name:r|w|d:label ...' (see catalog.ts). */
  caps: string
  /** Capability name -> argument descriptions for the planner (first word before ' (' is shown on approval cards). */
  args: Record<string, Record<string, string>>
  handlers: Record<string, Handler>
  /** Env check: returns an error message when the app is not configured on the server. */
  configured?: () => string | null
  connect?: AppConnector['connect']
  disconnect?: AppConnector['disconnect']
  /** Default for API-key apps: everything, once configured() passes. Login apps pass their own. */
  available?: AppConnector['available']
  /** Maps errors a provider throws that are not ApiError / NotConfiguredError / AuthRequiredError. */
  mapError?: (err: unknown) => ExecResult | null
}

export function defineConnector(spec: ConnectorSpec): AppConnector {
  const tag = `[${spec.id}]`
  const notConfigured = () => {
    const msg = spec.configured?.()
    return msg ? ({ ok: false, error: msg, code: 'not_configured' } as const) : null
  }
  const capabilities = parseCaps(spec.caps).map((c): Capability => ({ ...c, args: spec.args[c.name] ?? {} }))
  for (const c of capabilities) if (!spec.handlers[c.name]) throw new Error(`${spec.id}: no handler for ${c.name}`)
  const fail = (err: unknown, capability: string): ExecResult => {
    if (err instanceof NotConfiguredError) return { ok: false, error: err.message, code: 'not_configured' }
    if (err instanceof AuthRequiredError) return { ok: false, error: err.message, code: 'auth_required', authUrl: err.authUrl }
    const mapped = spec.mapError?.(err)
    if (mapped) return mapped
    if (err instanceof ApiError) {
      console.error(`${tag} ${capability} ${err.status} ${err.message}`)
      return apiErrorResult(spec.name, err)
    }
    throw err
  }
  return {
    info: {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      platforms: spec.platforms,
      mode: 'real',
      auth: spec.auth,
      keywords: spec.keywords,
      description: spec.description,
      capabilities,
    },
    async connect(ctx) {
      const nc = notConfigured()
      if (nc) return nc
      if (!spec.connect) return { ok: true }
      try {
        return await spec.connect(ctx)
      } catch (err) {
        const r = fail(err, 'connect')
        return r.ok ? { ok: true } : r
      }
    },
    disconnect: spec.disconnect,
    available: spec.available ?? (spec.auth === 'api_key' ? async () => (notConfigured() ? [] : [...new Set(capabilities.map((c) => c.scope))]) : undefined),
    async execute(ctx, capability, args) {
      const nc = notConfigured()
      if (nc) return nc
      const h = spec.handlers[capability]
      if (!h) return { ok: false, error: '지원하지 않는 기능입니다.', code: 'not_supported' }
      try {
        return await h(ctx, args)
      } catch (err) {
        return fail(err, capability)
      }
    },
  }
}

/** "head N개\n· row\n· row" (or "head: 없음"), for list results shown in chat. */
export function listSummary<T>(head: string, items: T[], row: (x: T) => string): string {
  return items.length ? [`${head} ${items.length}개`, ...items.map((x) => `· ${row(x)}`)].join('\n') : `${head}: 없음`
}

export const invalid =(error: string): ExecResult => ({ ok: false, error, code: 'invalid_args' })
