/**
 * Test helpers for connector tests. MOCK ONLY: a fake fetch stands in for every outside service.
 */
import assert from 'node:assert/strict'
import { ConnectorManager } from './manager.js'
import { GoogleOAuth } from './google/oauth.js'
import { memoryTokenStore } from './tokenStore.js'
import type { AppConnector, Args } from './types.js'

export const U = 'user-a'
export type FakeCall = { url: URL; init: RequestInit; body: string }
export type Reply = { status?: number; json?: unknown } | undefined
export type Route = (url: URL, init: RequestInit, body: string) => Reply

/** A fetch that answers with `route` (404 when it returns undefined) and records every call. */
export function fakeFetch(route: Route) {
  const calls: FakeCall[] = []
  const fn = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const body = typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : ''
    calls.push({ url, init, body })
    const r = route(url, init, body) ?? { status: 404, json: { error: 'not found' } }
    const status = r.status ?? 200
    return new Response(status === 204 ? null : JSON.stringify(r.json ?? {}), { status, headers: { 'Content-Type': 'application/json' } })
  }
  return { fn: fn as unknown as typeof fetch, calls }
}

export function header(c: FakeCall, name: string): string {
  const h = c.init.headers as Record<string, string> | undefined
  return h?.[name] ?? h?.[name.toLowerCase()] ?? ''
}

/** Runs one capability through the manager and returns its result (or the rejection / approval request). */
export async function run(m: ConnectorManager, connector: string, capability: string, args: Args = {}) {
  const out = await m.execute(U, { connector, capability, args })
  if (out.status === 'done') return out.results[0]
  if (out.status === 'needs_approval') {
    const done = await m.approve(U, out.callId)
    return done.status === 'done' ? { ...done.results[0], approved: true } : { status: 'failed' as const, code: done.status === 'rejected' ? done.code : undefined, approved: true }
  }
  return { status: 'rejected' as const, code: out.code, error: out.error }
}

const GOOGLE_ENV = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:3001/oauth/google/callback' }

/** Google connector under test with a fake Google (token endpoint echoes `code` as the granted scopes). */
export function googleSetup(make: (oauth: GoogleOAuth, fetchFn: typeof fetch) => AppConnector, route: Route) {
  const api = fakeFetch((url, init, body) => {
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const p = new URLSearchParams(body)
      return { json: { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, scope: p.get('code') } }
    }
    assert.match(header({ url, init, body }, 'Authorization'), /^Bearer at1$/)
    return route(url, init, body)
  })
  const oauth = new GoogleOAuth(memoryTokenStore(), GOOGLE_ENV, api.fn)
  const m = new ConnectorManager({ timeoutMs: 1000 })
  const c = make(oauth, api.fn)
  m.register(c)
  /** Connects with these JARVIS scopes through the fake login. Returns the Google scopes the login asked for. */
  async function connect(scopes: string[]): Promise<string[]> {
    const r = await m.connect(U, c.info.id, scopes)
    if (r.ok) return []
    assert.equal(r.code, 'auth_required', r.error)
    const u = new URL(r.authUrl!)
    const asked = u.searchParams.get('scope')!.split(' ')
    await oauth.handleCallback(asked.join(' '), u.searchParams.get('state')!)
    assert.equal((await m.connect(U, c.info.id, scopes)).ok, true)
    return asked
  }
  /** Calls to the app's API (not the token endpoint). */
  const apiCalls = () => api.calls.filter((x) => x.url.hostname !== 'oauth2.googleapis.com')
  return { m, oauth, calls: api.calls, apiCalls, connect, id: c.info.id }
}
