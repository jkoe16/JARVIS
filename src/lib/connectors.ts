import { authHeaders } from './chat'

export type Scope = 'read' | 'write' | 'dangerous'
export type ConnectorCap = { name: string; label: string; risk: Scope; scope: Scope; needsApproval: boolean }
export type Connector = {
  id: string
  name: string
  category: string
  mode: 'real' | 'mock' | 'planned'
  auth: 'none' | 'oauth' | 'api_key' | 'local_agent'
  state: 'disconnected' | 'connected' | 'error' | 'unavailable'
  grantedScopes: string[]
  capabilities: ConnectorCap[]
  description?: string
  error?: string
}
export type ConnectResult = { ok: true; connector: Connector } | { ok: false; error: string; code: string; authUrl?: string }

/** complete: the login covers every permission the Google apps can use. */
export type GoogleStatus = { configured: boolean; loggedIn: boolean; complete: boolean; tokenStorage: 'supabase' | 'memory' }

export type KakaoStatus = { configured: boolean; loggedIn: boolean }

export const SCOPE_KO: Record<Scope, string> = { read: '조회', write: '작성', dangerous: '발송·삭제' }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...authHeaders() } })
  const data = await res.json().catch(() => null)
  // connect returns 200 with ok:false for auth_required; other failures carry an error body.
  if (!res.ok && !(data && 'ok' in data)) throw new Error(data?.error ?? `요청 실패 (${res.status})`)
  return data as T
}

export const connectorsApi = {
  list: () => api<{ connectors: Connector[] }>('/connectors?mode=real'),
  status: () => api<{ google: GoogleStatus; kakao?: KakaoStatus; openToPublic?: boolean }>('/connectors/status'),
  googleLogin: () => api<{ authUrl: string }>('/connectors/google/login', { method: 'POST' }),
  googleLogout: () => api<{ ok: boolean }>('/connectors/google/logout', { method: 'POST' }),
  kakaoLogin: () => api<{ authUrl: string }>('/connectors/kakao/login', { method: 'POST' }),
  kakaoLogout: () => api<{ ok: boolean }>('/connectors/kakao/logout', { method: 'POST' }),
  connect: (id: string, scopes: string[]) => api<ConnectResult>(`/connectors/${id}/connect`, { method: 'POST', body: JSON.stringify({ scopes }) }),
  disconnect: (id: string) => api<{ ok: boolean }>(`/connectors/${id}/disconnect`, { method: 'POST' }),
}
