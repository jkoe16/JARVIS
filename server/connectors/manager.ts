import { randomUUID } from 'node:crypto'
import type {
  AppConnector,
  Args,
  Capability,
  ConnectionState,
  ConnectorContext,
  ConnectorInfo,
  ConnectorMode,
  ErrorCode,
  Platform,
} from './types.js'

/**
 * Connector Manager 1.0: registry, connection and permission state, command routing,
 * approval for dangerous calls, multi-app sequences, error handling and a run log.
 * State is per user and in memory only (no database change); it resets when the server restarts.
 */

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
const APPROVAL_TTL_MS = 10 * 60 * 1000
const MAX_HISTORY = 200
const MAX_STEPS = 5
const MAX_ARGS_CHARS = 10_000

export type Call = { connector: string; capability: string; args?: Args }
export type CallResult = {
  connector: string
  capability: string
  label: string
  mode: ConnectorMode
  status: 'succeeded' | 'failed' | 'skipped'
  summary?: string
  error?: string
  code?: ErrorCode
  authUrl?: string
  data?: unknown
}
export type StepView = { connector: string; capability: string; label: string; risk: Capability['risk']; needsApproval: boolean; mode: ConnectorMode }
export type ExecOutcome =
  | { status: 'done'; ok: boolean; results: CallResult[] }
  | { status: 'needs_approval'; callId: string; expiresAt: string; steps: StepView[] }
  | { status: 'rejected'; error: string; code: ErrorCode; step?: number }
export type HistoryEntry = {
  id: string
  at: string
  connector: string
  capability: string
  mode: ConnectorMode
  status: 'succeeded' | 'failed' | 'skipped' | 'needs_approval' | 'cancelled' | 'expired' | 'rejected'
  summary: string
}
export type ConnectorView = ConnectorInfo & { state: ConnectionState; grantedScopes: string[]; connectedAt?: string; error?: string }
export type Selection = { id: string; name: string; mode: ConnectorMode; state: ConnectionState; score: number; capabilities: Capability[] }

type Fail = { ok: false; error: string; code: ErrorCode; authUrl?: string }
type Link = { state: ConnectionState; scopes: Set<string>; connectedAt?: string; error?: string }
type Pending = { id: string; calls: Call[]; expiresAt: number }
type UserState = { links: Map<string, Link>; pending: Map<string, Pending>; history: HistoryEntry[] }
type Checked = { c: AppConnector; cap: Capability; args: Args }

class TimeoutError extends Error {}

const norm = (s: string) => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '')
const fail = (error: string, code: ErrorCode): Fail => ({ ok: false, error, code })

export class ConnectorManager {
  private connectors = new Map<string, AppConnector>()
  private users = new Map<string, UserState>()
  private timeoutMs: number

  constructor(opts: { timeoutMs?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? 30_000
  }

  // ---- registry ----

  /** Adds an app. Throws on a bad definition. Use replace to swap a planned entry for a real one. */
  register(connector: AppConnector, opts: { replace?: boolean } = {}) {
    const { id, capabilities } = connector.info
    if (!ID_RE.test(id)) throw new Error(`invalid connector id: ${id}`)
    if (this.connectors.has(id) && !opts.replace) throw new Error(`connector already registered: ${id}`)
    const names = new Set<string>()
    for (const cap of capabilities) {
      if (!cap.name || names.has(cap.name)) throw new Error(`duplicate or empty capability in ${id}: ${cap.name}`)
      if (!cap.scope) throw new Error(`capability without scope in ${id}: ${cap.name}`)
      if (cap.risk === 'dangerous' && !cap.needsApproval) throw new Error(`dangerous capability must need approval: ${id}.${cap.name}`)
      names.add(cap.name)
    }
    this.connectors.set(id, connector)
    // A replaced connector starts disconnected for everyone.
    for (const u of this.users.values()) u.links.delete(id)
  }

  unregister(id: string) {
    const had = this.connectors.delete(id)
    for (const u of this.users.values()) u.links.delete(id)
    return had
  }

  has(id: string) {
    return this.connectors.has(id)
  }

  list(userId: string, filter: { category?: string; platform?: Platform; mode?: ConnectorMode } = {}): ConnectorView[] {
    return [...this.connectors.values()]
      .filter(({ info }) => (!filter.category || info.category === filter.category) && (!filter.platform || info.platforms.includes(filter.platform)) && (!filter.mode || info.mode === filter.mode))
      .map((c) => this.view(userId, c))
  }

  get(userId: string, id: string): ConnectorView | null {
    const c = this.connectors.get(id)
    return c ? this.view(userId, c) : null
  }

  private view(userId: string, c: AppConnector): ConnectorView {
    const link = this.link(userId, c)
    return { ...c.info, state: link.state, grantedScopes: [...link.scopes], connectedAt: link.connectedAt, error: link.error }
  }

  private user(userId: string): UserState {
    let u = this.users.get(userId)
    if (!u) this.users.set(userId, (u = { links: new Map(), pending: new Map(), history: [] }))
    return u
  }

  private link(userId: string, c: AppConnector): Link {
    const u = this.user(userId)
    let l = u.links.get(c.info.id)
    if (!l) u.links.set(c.info.id, (l = { state: c.info.mode === 'planned' ? 'unavailable' : 'disconnected', scopes: new Set() }))
    return l
  }

  // ---- connection and permissions ----

  /** Connects with the given scopes (default: read only, least privilege). */
  async connect(userId: string, id: string, requested?: string[]): Promise<{ ok: true; connector: ConnectorView } | Fail> {
    const c = this.connectors.get(id)
    if (!c) return fail('등록되지 않은 앱입니다.', 'not_found')
    if (c.info.mode === 'planned') return fail(`${c.info.name} 연결은 아직 지원하지 않습니다.`, 'not_supported')
    const scopes = requested ?? (c.info.capabilities.some((x) => x.scope === 'read') ? ['read'] : [])
    const bad = this.unknownScopes(c, scopes)
    if (bad) return bad
    const link = this.link(userId, c)
    try {
      // The connector sees the scopes being requested, so it can ask the service for exactly those.
      const ctx = (signal: AbortSignal): ConnectorContext => ({ userId, grantedScopes: new Set(scopes), signal })
      const res = await this.withTimeout((signal) => (c.connect ? c.connect(ctx(signal)) : Promise.resolve({ ok: true as const })))
      if (!res.ok) {
        const state = res.code === 'agent_offline' ? 'unavailable' : res.code === 'auth_required' ? link.state : 'error'
        Object.assign(link, { state, error: res.error })
        return { ...fail(res.error, res.code ?? 'failed'), authUrl: res.authUrl }
      }
    } catch (err) {
      console.error(`[connectors] connect ${id}`, err)
      const error = err instanceof TimeoutError ? '연결 시간이 초과되었습니다.' : '연결 중 오류가 발생했습니다.'
      Object.assign(link, { state: 'error', error })
      return fail(error, err instanceof TimeoutError ? 'timeout' : 'failed')
    }
    Object.assign(link, { state: 'connected', scopes: new Set(scopes), connectedAt: new Date().toISOString(), error: undefined })
    return { ok: true, connector: this.view(userId, c) }
  }

  async disconnect(userId: string, id: string): Promise<{ ok: true } | Fail> {
    const c = this.connectors.get(id)
    if (!c) return fail('등록되지 않은 앱입니다.', 'not_found')
    const link = this.link(userId, c)
    if (link.state === 'connected' && c.disconnect) {
      await this.withTimeout((signal) => c.disconnect!(this.ctx(userId, link, signal))).catch((err) => console.error(`[connectors] disconnect ${id}`, err))
    }
    Object.assign(link, { state: c.info.mode === 'planned' ? 'unavailable' : 'disconnected', scopes: new Set(), connectedAt: undefined, error: undefined })
    return { ok: true }
  }

  /**
   * Connects every app to what it can use now (available()), minus what the user turned off ('app' or 'app:scope').
   * Apps without available() are left as they are.
   */
  async sync(userId: string, off: ReadonlySet<string>, blocked: (info: ConnectorInfo) => boolean = () => false) {
    await Promise.all(
      [...this.connectors.values()].map(async (c) => {
        const { id } = c.info
        if (!c.available) return
        let scopes: string[]
        try {
          scopes = blocked(c.info) || off.has(id) ? [] : (await c.available(userId)).filter((s) => !off.has(`${id}:${s}`))
        } catch (err) {
          console.error(`[connectors] sync ${id}`, err)
          return
        }
        const link = this.link(userId, c)
        if (scopes.length) Object.assign(link, { state: 'connected', scopes: new Set(scopes), connectedAt: link.connectedAt ?? new Date().toISOString(), error: undefined })
        else if (link.state === 'connected') Object.assign(link, { state: 'disconnected', scopes: new Set(), connectedAt: undefined })
      }),
    )
  }

  setPermissions(userId: string, id: string, change: { grant?: string[]; revoke?: string[] }): { ok: true; connector: ConnectorView } | Fail {
    const c = this.connectors.get(id)
    if (!c) return fail('등록되지 않은 앱입니다.', 'not_found')
    const link = this.link(userId, c)
    if (link.state !== 'connected') return fail(`${c.info.name}이(가) 연결되어 있지 않습니다.`, 'not_connected')
    const bad = this.unknownScopes(c, [...(change.grant ?? []), ...(change.revoke ?? [])])
    if (bad) return bad
    for (const s of change.grant ?? []) link.scopes.add(s)
    for (const s of change.revoke ?? []) link.scopes.delete(s)
    return { ok: true, connector: this.view(userId, c) }
  }

  private unknownScopes(c: AppConnector, scopes: string[]): Fail | null {
    const known = new Set(c.info.capabilities.map((x) => x.scope))
    const bad = scopes.filter((s) => !known.has(s))
    return bad.length ? fail(`알 수 없는 권한입니다: ${bad.join(', ')}`, 'invalid_args') : null
  }

  // ---- execution ----

  /**
   * Runs one call or a sequence (max 5) in order. Everything is checked before anything runs.
   * If any step needs approval, nothing runs until approve(callId).
   * In a sequence, '{{prev}}' in a string argument is replaced by the previous step's summary.
   */
  async execute(userId: string, input: Call | Call[]): Promise<ExecOutcome> {
    const calls = Array.isArray(input) ? input : [input]
    if (calls.length === 0 || calls.length > MAX_STEPS) return { status: 'rejected', error: `한 번에 1~${MAX_STEPS}단계까지 실행할 수 있습니다.`, code: 'invalid_args' }
    const checked = this.checkAll(userId, calls)
    if (!Array.isArray(checked)) {
      this.log(userId, calls[checked.step] ?? calls[0], 'rejected', checked.error)
      return checked
    }
    if (checked.some((x) => x.cap.needsApproval)) {
      const u = this.user(userId)
      this.sweep(u)
      const pending: Pending = { id: randomUUID(), calls, expiresAt: Date.now() + APPROVAL_TTL_MS }
      u.pending.set(pending.id, pending)
      for (const x of checked) this.log(userId, { connector: x.c.info.id, capability: x.cap.name }, 'needs_approval', `${x.cap.label}: 승인 대기`)
      return { status: 'needs_approval', callId: pending.id, expiresAt: new Date(pending.expiresAt).toISOString(), steps: checked.map(stepView) }
    }
    return this.runAll(userId, checked)
  }

  /** Runs an approved call. Re-checks connection and permissions, since they may have changed. */
  async approve(userId: string, callId: string): Promise<ExecOutcome> {
    const u = this.user(userId)
    const p = u.pending.get(callId)
    if (!p) return { status: 'rejected', error: '승인 대기 중인 작업이 없습니다.', code: 'not_found' }
    u.pending.delete(callId)
    if (p.expiresAt < Date.now()) {
      for (const c of p.calls) this.log(userId, c, 'expired', '승인 시간이 지났습니다.')
      return { status: 'rejected', error: '승인 시간이 지나 실행하지 않았습니다. 다시 요청하세요.', code: 'invalid_args' }
    }
    const checked = this.checkAll(userId, p.calls)
    if (!Array.isArray(checked)) {
      this.log(userId, p.calls[checked.step ?? 0], 'rejected', checked.error)
      return checked
    }
    return this.runAll(userId, checked)
  }

  /** Checks one call without running it (connected, permission, argument size). For planners that show a plan first. */
  validate(userId: string, call: Call): { ok: true; name: string; capability: Capability; mode: ConnectorMode } | Fail {
    const r = this.check(userId, call)
    return r.ok ? { ok: true, name: r.value.c.info.name, capability: r.value.cap, mode: r.value.c.info.mode } : r
  }

  /**
   * Runs calls the user has already approved elsewhere (the task engine's approval card).
   * Same checks as execute(), but no second approval step. Only for callers that collected approval themselves.
   */
  async executeApproved(userId: string, input: Call | Call[]): Promise<ExecOutcome> {
    const calls = Array.isArray(input) ? input : [input]
    if (calls.length === 0 || calls.length > MAX_STEPS) return { status: 'rejected', error: `한 번에 1~${MAX_STEPS}단계까지 실행할 수 있습니다.`, code: 'invalid_args' }
    const checked = this.checkAll(userId, calls)
    if (!Array.isArray(checked)) {
      this.log(userId, calls[checked.step] ?? calls[0], 'rejected', checked.error)
      return checked
    }
    return this.runAll(userId, checked)
  }

  cancel(userId: string, callId: string): boolean {
    const u = this.user(userId)
    const p = u.pending.get(callId)
    if (!p) return false
    u.pending.delete(callId)
    for (const c of p.calls) this.log(userId, c, 'cancelled', '사용자가 취소했습니다.')
    return true
  }

  private checkAll(userId: string, calls: Call[]): Checked[] | (Extract<ExecOutcome, { status: 'rejected' }> & { step: number }) {
    const out: Checked[] = []
    for (let i = 0; i < calls.length; i++) {
      const r = this.check(userId, calls[i])
      if (!r.ok) return { status: 'rejected', error: calls.length > 1 ? `${i + 1}단계: ${r.error}` : r.error, code: r.code, step: i }
      out.push(r.value)
    }
    return out
  }

  private check(userId: string, call: Call): { ok: true; value: Checked } | Fail {
    if (!call || typeof call.connector !== 'string' || typeof call.capability !== 'string') return fail('잘못된 명령 형식입니다.', 'invalid_args')
    const c = this.connectors.get(call.connector)
    if (!c) return fail(`등록되지 않은 앱입니다: ${call.connector}`, 'not_found')
    const cap = c.info.capabilities.find((x) => x.name === call.capability)
    if (!cap) return fail(`${c.info.name}에는 '${call.capability}' 기능이 없습니다.`, 'not_supported')
    if (c.info.mode === 'planned') return fail(`${c.info.name}의 '${cap.label}' 기능은 아직 지원하지 않습니다.`, 'not_supported')
    const link = this.link(userId, c)
    if (link.state !== 'connected') return fail(`${c.info.name}이(가) 연결되어 있지 않습니다.`, 'not_connected')
    if (!link.scopes.has(cap.scope)) return fail(`${c.info.name}의 '${cap.scope}' 권한이 없습니다.`, 'permission_denied')
    const args = call.args ?? {}
    if (typeof args !== 'object' || Array.isArray(args) || args === null) return fail('인자 형식이 잘못되었습니다.', 'invalid_args')
    if (JSON.stringify(args).length > MAX_ARGS_CHARS) return fail('인자가 너무 깁니다.', 'invalid_args')
    return { ok: true, value: { c, cap, args } }
  }

  private async runAll(userId: string, steps: Checked[]): Promise<ExecOutcome> {
    const results: CallResult[] = []
    let prev = ''
    let failed = false
    for (const { c, cap, args } of steps) {
      const base = { connector: c.info.id, capability: cap.name, label: cap.label, mode: c.info.mode }
      if (failed) {
        results.push({ ...base, status: 'skipped' })
        this.log(userId, base, 'skipped', '이전 단계 실패로 건너뜀')
        continue
      }
      const filled = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? v.replaceAll('{{prev}}', prev) : v]))
      const r = await this.runOne(userId, c, cap, filled)
      results.push({ ...base, ...r })
      this.log(userId, base, r.status, r.status === 'succeeded' ? (r.summary ?? '') : (r.error ?? ''))
      if (r.status === 'failed') failed = true
      else prev = r.summary ?? ''
    }
    return { status: 'done', ok: !failed, results }
  }

  private async runOne(userId: string, c: AppConnector, cap: Capability, args: Args): Promise<Pick<CallResult, 'status' | 'summary' | 'error' | 'code' | 'authUrl' | 'data'>> {
    const link = this.link(userId, c)
    try {
      const r = await this.withTimeout((signal) => c.execute(this.ctx(userId, link, signal), cap.name, args))
      if (r.ok) return { status: 'succeeded', summary: r.summary, data: r.data }
      if (r.code === 'agent_offline') link.state = 'unavailable'
      if (r.code === 'auth_required') link.error = r.error
      return { status: 'failed', error: r.error, code: r.code ?? 'failed', authUrl: r.authUrl }
    } catch (err) {
      console.error(`[connectors] ${c.info.id}.${cap.name}`, err)
      if (err instanceof TimeoutError) return { status: 'failed', error: '앱 응답 시간이 초과되었습니다.', code: 'timeout' }
      return { status: 'failed', error: '앱 실행 중 오류가 발생했습니다.', code: 'failed' }
    }
  }

  private ctx(userId: string, link: Link, signal: AbortSignal): ConnectorContext {
    return { userId, grantedScopes: new Set(link.scopes), signal }
  }

  private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort()
        reject(new TimeoutError('timeout'))
      }, this.timeoutMs)
    })
    try {
      return await Promise.race([fn(ac.signal), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private sweep(u: UserState) {
    const now = Date.now()
    for (const [id, p] of u.pending) if (p.expiresAt < now) u.pending.delete(id)
  }

  // ---- AI selection (extension point) ----

  /**
   * Ranks apps that fit a command by keywords. Rule-based for now; an AI planner can use
   * describeForPlanner() for the exact list of what can run.
   */
  select(userId: string, text: string, limit = 5): Selection[] {
    const t = norm(text)
    if (!t) return []
    const out: Selection[] = []
    for (const c of this.connectors.values()) {
      let score = 0
      for (const k of c.info.keywords) {
        const nk = norm(k)
        if (nk.length >= 2 && t.includes(nk)) score += nk.length >= 4 ? 2 : 1
      }
      if (t.includes(norm(c.info.name))) score += 2
      if (score > 0) {
        for (const cap of c.info.capabilities) if (t.includes(norm(cap.label))) score += 1
        out.push({ id: c.info.id, name: c.info.name, mode: c.info.mode, state: this.link(userId, c).state, score, capabilities: c.info.capabilities })
      }
    }
    // Usable apps first, then by score.
    const rank = (s: Selection) => (s.state === 'connected' ? 2 : s.mode !== 'planned' ? 1 : 0)
    return out.sort((a, b) => b.score - a.score || rank(b) - rank(a)).slice(0, limit)
  }

  /** Text list of what can actually run for this user, for an AI planner prompt. */
  describeForPlanner(userId: string): string {
    const lines: string[] = []
    for (const c of this.connectors.values()) {
      const link = this.link(userId, c)
      if (c.info.mode === 'planned' || link.state !== 'connected') continue
      for (const cap of c.info.capabilities) {
        if (!link.scopes.has(cap.scope)) continue
        const args = cap.args ? ` args: ${Object.entries(cap.args).map(([k, v]) => `${k}(${v})`).join(', ')}` : ''
        lines.push(`- ${c.info.id}.${cap.name}: ${c.info.name} ${cap.label}${cap.needsApproval ? ' [승인 필요]' : ''}${args}`)
      }
    }
    return lines.join('\n')
  }

  // ---- history ----

  history(userId: string, limit = 50): HistoryEntry[] {
    return this.user(userId).history.slice(-Math.max(1, Math.min(limit, MAX_HISTORY))).reverse()
  }

  private log(userId: string, call: Pick<Call, 'connector' | 'capability'>, status: HistoryEntry['status'], summary: string) {
    const h = this.user(userId).history
    const mode = this.connectors.get(call?.connector)?.info.mode ?? 'planned'
    h.push({ id: randomUUID(), at: new Date().toISOString(), connector: String(call?.connector ?? ''), capability: String(call?.capability ?? ''), mode, status, summary: summary.slice(0, 300) })
    if (h.length > MAX_HISTORY) h.splice(0, h.length - MAX_HISTORY)
  }
}

function stepView({ c, cap }: Checked): StepView {
  return { connector: c.info.id, capability: cap.name, label: cap.label, risk: cap.risk, needsApproval: cap.needsApproval, mode: c.info.mode }
}
