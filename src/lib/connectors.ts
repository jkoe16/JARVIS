import { authHeaders } from './chat'

export type Scope = 'read' | 'write' | 'dangerous'
export type ConnectorCap = { name: string; label: string; risk: Scope; scope: Scope; needsApproval: boolean }
export type Connector = {
  id: string
  name: string
  category: string
  mode: 'real' | 'mock' | 'planned'
  state: 'disconnected' | 'connected' | 'error' | 'unavailable'
  grantedScopes: string[]
  capabilities: ConnectorCap[]
  description?: string
  error?: string
}
export type ConnectResult = { ok: true; connector: Connector } | { ok: false; error: string; code: string; authUrl?: string }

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
  status: () => api<{ google: { configured: boolean; tokenStorage: 'supabase' | 'memory' }; openToPublic?: boolean }>('/connectors/status'),
  connect: (id: string, scopes: string[]) => api<ConnectResult>(`/connectors/${id}/connect`, { method: 'POST', body: JSON.stringify({ scopes }) }),
  disconnect: (id: string) => api<{ ok: boolean }>(`/connectors/${id}/disconnect`, { method: 'POST' }),
}

/** Scopes the user chose per app, kept in this browser so the app reconnects after a server restart. */
const SAVED_KEY = 'jarvis.connectors'
export function savedScopes(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '{}')
  } catch {
    return {}
  }
}
export function saveScopes(id: string, scopes: string[] | null) {
  const all = savedScopes()
  if (scopes) all[id] = scopes
  else delete all[id]
  localStorage.setItem(SAVED_KEY, JSON.stringify(all))
}

/**
 * Silent reconnect on page load: the server's connection state is in memory and resets on restart,
 * but the login (token) may still be valid. Never opens a login window.
 */
export async function restoreConnections() {
  for (const [id, scopes] of Object.entries(savedScopes())) {
    await connectorsApi.connect(id, scopes).catch(() => undefined)
  }
}
