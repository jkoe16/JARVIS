import { Router } from 'express'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export type ChatMessage = { role: 'user' | 'assistant'; content: string }

export const MEMORY_TYPES = ['profile', 'preference', 'fact', 'task', 'project'] as const
export type MemoryType = (typeof MEMORY_TYPES)[number]
export type Memory = {
  id: string
  project: string
  type: MemoryType
  content: string
  importance: number
  source: 'auto' | 'user_request' | 'manual'
  created_at?: string
  updated_at?: string
}
export type ScoredMemory = Pick<Memory, 'id' | 'project' | 'type' | 'content' | 'importance'> & { score: number }
export type Conversation = { id: string; project: string; title: string; created_at: string; updated_at: string }

/** Storage operations. Every call takes userId and must only touch that user's rows. */
export interface Store {
  upsertConversation(userId: string, id: string, project: string, title: string): Promise<void>
  addMessages(userId: string, conversationId: string, msgs: (ChatMessage & { provider?: string })[]): Promise<void>
  listConversations(userId: string, project: string | null): Promise<Conversation[]>
  getMessages(userId: string, conversationId: string): Promise<ChatMessage[]>
  deleteConversation(userId: string, id: string): Promise<void>
  deleteConversationsOlderThan(userId: string, days: number): Promise<number>
  searchMessages(userId: string, query: string): Promise<{ conversation_id: string; title: string; role: string; content: string; created_at: string }[]>
  listMemories(userId: string, project: string | null): Promise<Memory[]>
  searchMemories(userId: string, query: string, project: string, limit: number): Promise<ScoredMemory[]>
  addMemory(userId: string, m: Omit<Memory, 'id'> & { conversation_id?: string | null }): Promise<Memory>
  updateMemory(userId: string, id: string, patch: Partial<Pick<Memory, 'content' | 'type' | 'importance' | 'project'>>): Promise<void>
  deleteMemory(userId: string, id: string): Promise<void>
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class StoreError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

function check<T>(r: { data: T; error: { message: string; code?: string } | null }): T {
  if (r.error) throw new StoreError(r.error.message, r.error.code)
  return r.data
}

export function supabaseStore(db: SupabaseClient): Store {
  return {
    async upsertConversation(userId, id, project, title) {
      // Only creates; never moves another user's conversation (ignoreDuplicates).
      check(await db.from('conversations').upsert({ id, user_id: userId, project, title }, { onConflict: 'id', ignoreDuplicates: true }))
      check(await db.from('conversations').update({ project }).eq('id', id).eq('user_id', userId))
    },
    async addMessages(userId, conversationId, msgs) {
      const owned = check(await db.from('conversations').select('id').eq('id', conversationId).eq('user_id', userId))
      if (!owned?.length) throw new StoreError('conversation not found')
      check(
        await db.from('messages').insert(
          msgs.map((m) => ({ conversation_id: conversationId, user_id: userId, role: m.role, content: m.content, provider: m.provider ?? null })),
        ),
      )
    },
    async listConversations(userId, project) {
      let q = db.from('conversations').select('id, project, title, created_at, updated_at').eq('user_id', userId)
      if (project !== null) q = q.eq('project', project)
      return check(await q.order('updated_at', { ascending: false }).limit(50)) as Conversation[]
    },
    async getMessages(userId, conversationId) {
      return check(
        await db.from('messages').select('role, content').eq('user_id', userId).eq('conversation_id', conversationId).order('id').limit(400),
      ) as ChatMessage[]
    },
    async deleteConversation(userId, id) {
      check(await db.from('conversations').delete().eq('id', id).eq('user_id', userId))
    },
    async deleteConversationsOlderThan(userId, days) {
      const before = new Date(Date.now() - days * 86400_000).toISOString()
      const rows = check(await db.from('conversations').delete().eq('user_id', userId).lt('updated_at', before).select('id'))
      return rows?.length ?? 0
    },
    async searchMessages(userId, query) {
      return check(await db.rpc('search_messages', { p_user: userId, p_query: query, p_limit: 20 }))
    },
    async listMemories(userId, project) {
      const rows = check(
        await db
          .from('memories')
          .select('id, project, type, content, importance, source, created_at, updated_at')
          .eq('user_id', userId)
          .order('importance', { ascending: false })
          .order('updated_at', { ascending: false })
          .limit(300),
      ) as Memory[]
      // Project filter in JS: PostgREST can't express "project in ('', x)" with an empty string reliably.
      return project === null ? rows : rows.filter((m) => m.project === '' || m.project === project)
    },
    async searchMemories(userId, query, project, limit) {
      return check(await db.rpc('search_memories', { p_user: userId, p_query: query, p_project: project, p_limit: limit }))
    },
    async addMemory(userId, m) {
      return check(await db.from('memories').insert({ ...m, user_id: userId }).select().single()) as Memory
    },
    async updateMemory(userId, id, patch) {
      check(await db.from('memories').update(patch).eq('id', id).eq('user_id', userId))
    },
    async deleteMemory(userId, id) {
      check(await db.from('memories').delete().eq('id', id).eq('user_id', userId))
    },
  }
}

const CONTEXT_CHARS = 1500
// Same type and this similar = the same memory (e.g. "이름은 민수" -> "이름은 김민수").
const DUPLICATE_SCORE = 0.65
const RELATED_SCORE = 0.15

const EXTRACT_PROMPT = `너는 개인 비서의 기억 관리자다. 사용자와 비서의 최근 대화 한 턴과, 이미 저장된 관련 기억 목록을 보고 장기 기억 변경 사항을 JSON으로만 출력한다.

규칙:
- 사용자가 자신에 대해 분명하게 말한 사실, 선호, 진행 중인 프로젝트, 해야 할 일만 저장한다.
- 추측, 가정, "아마", "~일지도", 농담, 일시적인 잡담, 비서가 한 말은 저장하지 않는다.
- 사용자가 "기억해"라고 요청한 내용은 importance 4 이상으로 저장한다.
- 사용자가 잊으라고/삭제하라고 하면 해당 기억을 delete 한다.
- 이미 있는 기억과 같은 내용이면 저장하지 않는다. 내용이 바뀌었으면 update 한다.
- content는 3인칭 한 문장으로 짧게 쓴다. 예: "사용자의 이름은 민수다."
- 저장할 것이 없으면 {"ops": []} 를 출력한다.

출력 형식:
{"ops": [
  {"op": "add", "type": "profile|preference|fact|task|project", "content": "...", "importance": 1-5},
  {"op": "update", "id": "기존 기억 id", "content": "...", "importance": 1-5},
  {"op": "delete", "id": "기존 기억 id"}
]}`

type Op =
  | { op: 'add'; type: MemoryType; content: string; importance: number }
  | { op: 'update'; id: string; content: string; importance?: number }
  | { op: 'delete'; id: string }

function clampImportance(n: unknown) {
  const v = Math.round(Number(n))
  return Number.isFinite(v) ? Math.min(5, Math.max(1, v)) : 3
}

/** Parses and validates the AI's JSON. Ids must be among `allowedIds` (this user's related memories). */
export function parseOps(raw: string, allowedIds: Set<string>): Op[] {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return []
  let data: unknown
  try {
    data = JSON.parse(match[0])
  } catch {
    return []
  }
  const ops = (data as { ops?: unknown })?.ops
  if (!Array.isArray(ops)) return []
  const out: Op[] = []
  for (const o of ops.slice(0, 10)) {
    const content = typeof o?.content === 'string' ? o.content.trim().slice(0, 500) : ''
    if (o?.op === 'add' && content && MEMORY_TYPES.includes(o.type)) {
      out.push({ op: 'add', type: o.type, content, importance: clampImportance(o.importance) })
    } else if (o?.op === 'update' && allowedIds.has(o.id) && content) {
      out.push({ op: 'update', id: o.id, content, importance: o.importance === undefined ? undefined : clampImportance(o.importance) })
    } else if (o?.op === 'delete' && allowedIds.has(o.id)) {
      out.push({ op: 'delete', id: o.id })
    }
  }
  return out
}

/** User-facing explanation for common Supabase setup problems (no secrets included). */
function explainStoreError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  if (isQuotaError(err)) return 'Supabase 무료 사용량을 초과했습니다.'
  if (/schema cache|does not exist|relation .* not exist|Could not find the (table|function)/i.test(msg))
    return 'Supabase에 기억용 표가 없습니다. Supabase SQL Editor에서 001_memory.sql을 실행하세요.'
  if (/invalid api key|jwt|apikey|unauthorized|no api key/i.test(msg))
    return 'Supabase 키가 올바르지 않습니다. SUPABASE_SERVICE_ROLE_KEY에 service_role(또는 sb_secret_) 키를 넣었는지 확인하세요.'
  if (/permission denied|row-level security/i.test(msg))
    return 'Supabase 권한 오류입니다. anon/publishable 키가 아니라 service_role(또는 sb_secret_) 키를 넣어야 합니다.'
  if (/fetch failed|ENOTFOUND|getaddrinfo|Invalid URL|ECONNREFUSED/i.test(msg))
    return 'Supabase 주소에 연결할 수 없습니다. SUPABASE_URL(https://xxxx.supabase.co)을 확인하세요.'
  return `기억 저장소 오류: ${msg.slice(0, 200)}`
}

function isQuotaError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  return /read-only transaction|quota|exceed|limit reached|402|restricted/i.test(msg)
}

export function createMemory(generateJson: (system: string, user: string) => Promise<string>, injected?: Store | null) {
  // Accept common paste mistakes: spaces, trailing slash, or the /rest/v1 suffix.
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || ''
  let lastError = ''
  let store: Store | null = null
  if (injected !== undefined) store = injected
  else if (url && key) {
    try {
      store = supabaseStore(createClient(url, key.trim(), { auth: { persistSession: false, autoRefreshToken: false } }))
    } catch (err) {
      // Bad SUPABASE_URL must not crash the server; chat keeps working without memory.
      lastError = `init: ${err instanceof Error ? err.message : String(err)}`
      console.error('[memory]', lastError)
    }
  }
  let quotaExceeded = false

  function recordError(where: string, err: unknown) {
    lastError = `${where}: ${err instanceof Error ? err.message : String(err)}`
    if (isQuotaError(err)) quotaExceeded = true
    console.error('[memory]', lastError)
  }

  /** Relevant memories as a system-prompt section. Never throws: chat must work without memory. */
  async function contextFor(userId: string, project: string, query: string): Promise<{ text: string; notice?: string }> {
    if (!store) return { text: '' }
    try {
      const [all, related] = await Promise.all([store.listMemories(userId, project), store.searchMemories(userId, query, project, 8)])
      // Always: profile/preferences (most important first). Plus: memories related to this message.
      const picked = new Map<string, { content: string; project: string }>()
      for (const m of related) if (m.score >= RELATED_SCORE) picked.set(m.id, m)
      for (const m of all) if (m.type === 'profile' || m.type === 'preference' || m.importance >= 5) picked.set(m.id, m)
      if (project) for (const m of all) if (m.project === project) picked.set(m.id, m)
      const lines: string[] = []
      let size = 0
      for (const m of picked.values()) {
        const line = `- ${m.project ? `[${m.project}] ` : ''}${m.content}`
        if (size + line.length > CONTEXT_CHARS) break
        lines.push(line)
        size += line.length
      }
      const notice = quotaExceeded ? 'Supabase 무료 사용량을 초과해 새 기억을 저장하지 못하고 있습니다. Supabase 대시보드를 확인하세요.' : undefined
      return { text: lines.length ? `[기억]${project ? ` 현재 프로젝트: ${project}` : ''}\n${lines.join('\n')}` : '', notice }
    } catch (err) {
      recordError('context', err)
      return { text: '' }
    }
  }

  /** Saves the turn (only the two new messages) and applies extracted memory changes. Never throws. */
  async function afterTurn(t: { userId: string; project: string; conversationId: string; userText: string; reply: string; provider: string }) {
    if (!store) return
    const convId = UUID.test(t.conversationId) ? t.conversationId : null
    try {
      if (convId) {
        await store.upsertConversation(t.userId, convId, t.project, t.userText.slice(0, 60))
        await store.addMessages(t.userId, convId, [
          { role: 'user', content: t.userText },
          { role: 'assistant', content: t.reply, provider: t.provider },
        ])
      }
    } catch (err) {
      recordError('save conversation', err)
    }
    try {
      const related = await store.searchMemories(t.userId, t.userText, t.project, 8)
      const relatedText = related.length ? related.map((m) => `- id=${m.id} (${m.type}) ${m.content}`).join('\n') : '(없음)'
      const raw = await generateJson(
        EXTRACT_PROMPT,
        `[기존 관련 기억]\n${relatedText}\n\n[사용자]\n${t.userText.slice(0, 3000)}\n\n[비서]\n${t.reply.slice(0, 1500)}`,
      )
      const ops = parseOps(raw, new Set(related.map((m) => m.id)))
      const explicit = /기억해|기억해줘|기억하고|remember/i.test(t.userText)
      for (const op of ops) await applyOp(t.userId, t.project, convId, op, explicit)
      if (ops.length) console.log(`[memory] ${t.userId}: ${ops.map((o) => o.op).join(', ')}`)
      quotaExceeded = false
    } catch (err) {
      recordError('extract', err)
    }
  }

  async function applyOp(userId: string, project: string, convId: string | null, op: Op, explicit: boolean) {
    if (!store) return
    if (op.op === 'delete') return store.deleteMemory(userId, op.id)
    if (op.op === 'update') return store.updateMemory(userId, op.id, { content: op.content, ...(op.importance ? { importance: op.importance } : {}) })
    // Duplicate check: very similar memory already exists -> update it instead of adding a new one.
    const candidates = await store.searchMemories(userId, op.content, project, 3)
    const top = candidates.find((m) => m.type === op.type && m.score >= DUPLICATE_SCORE)
    if (top) {
      if (top.content !== op.content || top.importance < op.importance)
        await store.updateMemory(userId, top.id, { content: op.content, importance: Math.max(top.importance, op.importance) })
      return
    }
    const memProject = op.type === 'profile' || op.type === 'preference' ? '' : project
    try {
      await store.addMemory(userId, {
        project: memProject,
        type: op.type,
        content: op.content,
        importance: explicit ? Math.max(4, op.importance) : op.importance,
        source: explicit ? 'user_request' : 'auto',
        conversation_id: convId,
      })
    } catch (err) {
      if (err instanceof StoreError && err.code === '23505') return // exact duplicate (unique index)
      throw err
    }
  }

  // REST API for the memory panel. All routes are scoped to res.locals.userId.
  const router = Router()
  const wrap =
    (fn: (req: import('express').Request, res: import('express').Response, userId: string) => Promise<unknown>) =>
    async (req: import('express').Request, res: import('express').Response) => {
      if (!store) {
        res.status(503).json({ error: 'Supabase가 설정되지 않았습니다 (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).' })
        return
      }
      try {
        const body = await fn(req, res, res.locals.userId)
        if (!res.headersSent) res.json(body ?? { ok: true })
      } catch (err) {
        recordError(`${req.method} ${req.path}`, err)
        res.status(isQuotaError(err) ? 507 : 500).json({ error: explainStoreError(err) })
      }
    }
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const projectParam = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 60) : null)

  router.get('/memory/status', (_req, res) => {
    res.json({ configured: Boolean(store), quotaExceeded, lastError: lastError ? explainStoreError(new Error(lastError)) : '' })
  })
  router.get(
    '/memories',
    wrap(async (req, _res, userId) => {
      const q = str(req.query.q, 200)
      if (q) return store!.searchMemories(userId, q, projectParam(req.query.project) ?? '', 30)
      return store!.listMemories(userId, projectParam(req.query.project))
    }),
  )
  router.post(
    '/memories',
    wrap(async (req, res, userId) => {
      const content = str(req.body?.content, 500)
      const type = MEMORY_TYPES.includes(req.body?.type) ? req.body.type : 'fact'
      if (!content) return void res.status(400).json({ error: '기억 내용을 입력하세요.' })
      return store!.addMemory(userId, { content, type, project: str(req.body?.project, 60), importance: clampImportance(req.body?.importance ?? 4), source: 'manual' })
    }),
  )
  router.patch(
    '/memories/:id',
    wrap(async (req, res, userId) => {
      if (!UUID.test(req.params.id as string)) return void res.status(400).json({ error: '잘못된 id' })
      const patch: Partial<Pick<Memory, 'content' | 'type' | 'importance' | 'project'>> = {}
      if (typeof req.body?.content === 'string' && req.body.content.trim()) patch.content = str(req.body.content, 500)
      if (MEMORY_TYPES.includes(req.body?.type)) patch.type = req.body.type
      if (req.body?.importance !== undefined) patch.importance = clampImportance(req.body.importance)
      if (typeof req.body?.project === 'string') patch.project = str(req.body.project, 60)
      await store!.updateMemory(userId, req.params.id as string, patch)
    }),
  )
  router.delete(
    '/memories/:id',
    wrap(async (req, res, userId) => {
      if (!UUID.test(req.params.id as string)) return void res.status(400).json({ error: '잘못된 id' })
      await store!.deleteMemory(userId, req.params.id as string)
    }),
  )
  router.get('/conversations', wrap(async (req, _res, userId) => store!.listConversations(userId, projectParam(req.query.project))))
  router.get(
    '/conversations/search',
    wrap(async (req, _res, userId) => {
      const q = str(req.query.q, 100).replace(/[%_\\]/g, (c) => `\\${c}`)
      return q ? store!.searchMessages(userId, q) : []
    }),
  )
  router.get(
    '/conversations/:id/messages',
    wrap(async (req, res, userId) => {
      if (!UUID.test(req.params.id as string)) return void res.status(400).json({ error: '잘못된 id' })
      return store!.getMessages(userId, req.params.id as string)
    }),
  )
  router.delete(
    '/conversations/:id',
    wrap(async (req, res, userId) => {
      if (!UUID.test(req.params.id as string)) return void res.status(400).json({ error: '잘못된 id' })
      await store!.deleteConversation(userId, req.params.id as string)
    }),
  )
  router.post(
    '/conversations/cleanup',
    wrap(async (req, _res, userId) => {
      const days = Math.max(7, Math.min(3650, Math.round(Number(req.body?.olderThanDays) || 90)))
      return { deleted: await store!.deleteConversationsOlderThan(userId, days), olderThanDays: days }
    }),
  )

  return { enabled: Boolean(store), contextFor, afterTurn, router }
}
