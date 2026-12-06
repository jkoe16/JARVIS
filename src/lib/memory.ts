import { authHeaders, type Message } from './chat'

export const MEMORY_TYPES = { profile: '기본 정보', preference: '선호', fact: '사실', task: '할 일', project: '프로젝트' } as const
export type MemoryType = keyof typeof MEMORY_TYPES
export type Memory = { id: string; project: string; type: MemoryType; content: string; importance: number; source?: string; updated_at?: string }
export type Conversation = { id: string; project: string; title: string; updated_at: string }
export type MessageHit = { conversation_id: string; title: string; role: string; content: string; created_at: string }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(init?.headers ?? {}) },
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error ?? `요청 실패 (${res.status})`)
  return data as T
}

const qs = (params: Record<string, string | undefined>) => {
  const p = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined) as [string, string][])
  return p.toString() ? `?${p}` : ''
}

export const memoryApi = {
  status: () => api<{ configured: boolean; quotaExceeded: boolean; lastError: string }>('/memory/status'),
  list: (project: string, q?: string) => api<Memory[]>(`/memories${qs({ project, q: q || undefined })}`),
  add: (m: Pick<Memory, 'content' | 'type' | 'project' | 'importance'>) => api<Memory>('/memories', { method: 'POST', body: JSON.stringify(m) }),
  update: (id: string, patch: Partial<Memory>) => api(`/memories/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (id: string) => api(`/memories/${id}`, { method: 'DELETE' }),
  conversations: (project?: string) => api<Conversation[]>(`/conversations${qs({ project })}`),
  searchMessages: (q: string) => api<MessageHit[]>(`/conversations/search${qs({ q })}`),
  messages: (id: string) => api<Message[]>(`/conversations/${id}/messages`),
  removeConversation: (id: string) => api(`/conversations/${id}`, { method: 'DELETE' }),
  cleanup: (olderThanDays: number) => api<{ deleted: number }>('/conversations/cleanup', { method: 'POST', body: JSON.stringify({ olderThanDays }) }),
}
