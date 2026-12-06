import { Router } from 'express'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { analyze, relevance, searchTerms, type Query } from './semantic.js'
import { createProjects, PROJECT_EXTRACT_RULES, supabaseProjectStore, type ProjectStore } from './projects.js'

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

const CONTEXT_CHARS = 1600
// Same type and this similar = the same topic (e.g. "이름은 민수" vs "이름은 김민수").
const DUPLICATE_SCORE = 0.65
// Same type and this similar = the same memory; nothing new to store.
const SAME_SCORE = 0.9
// Same type and this similar, and the user said it changed = replace it.
const CORRECTION_SCORE = 0.4
// Minimum combined relevance (semantic.ts) for a memory to be sent with a question.
const RELATED_SCORE = 0.3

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

type Intent = { remember: boolean; forget: boolean; correction: boolean }

/** What the user explicitly asked for in this message. */
export function detectIntent(text: string): Intent {
  return {
    remember: /기억해|기억해\s*줘|기억하고|저장해|remember/i.test(text),
    forget: /잊어|잊어버려|삭제해|지워|기억\s*(하지\s*마|삭제)|forget/i.test(text),
    correction: /바뀌었|바꿨|변경|정정|수정해|이제는|이젠|아니고|아니라|틀렸|잘못\s*(알|기억)|update|changed/i.test(text),
  }
}

/** Key words of a question for message search (2+ chars, common Korean particles removed). */
export function keywords(text: string): string[] {
  const stop = new Set(['그리고', '그런데', '어떻게', '뭐야', '뭐였지', '알려줘', '해줘', '있어', '했지', '무엇', '이거', '저거', '그거', '우리', '내가', '나는', '저는'])
  const words = text
    .toLowerCase()
    .split(/[^0-9a-z가-힣]+/)
    .map((w) => w.replace(/(에서|으로|이랑|하고|까지|부터|이야|이에요|예요|은|는|이|가|을|를|에|로|와|과|도|의|야|요)$/, ''))
    .filter((w) => w.length >= 2 && !stop.has(w))
  return [...new Set(words)].sort((a, b) => b.length - a.length)
}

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

export function createMemory(
  generateJson: (system: string, user: string) => Promise<string>,
  injected?: Store | null,
  injectedProjects?: ProjectStore | null,
) {
  let projectStore: ProjectStore | null = injectedProjects ?? null
  // Accept common paste mistakes: spaces, trailing slash, or the /rest/v1 suffix.
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || ''
  let lastError = ''
  let store: Store | null = null
  let db: SupabaseClient | null = null
  if (injected !== undefined) store = injected
  else if (url && key) {
    try {
      const client = createClient(url, key.trim(), { auth: { persistSession: false, autoRefreshToken: false } })
      store = supabaseStore(client)
      db = client
      projectStore = supabaseProjectStore(client)
    } catch (err) {
      // Bad SUPABASE_URL must not crash the server; chat keeps working without memory.
      lastError = `init: ${err instanceof Error ? err.message : String(err)}`
      console.error('[memory]', lastError)
    }
  }
  let quotaExceeded = false
  const projects = createProjects(projectStore)

  function recordError(where: string, err: unknown) {
    lastError = `${where}: ${err instanceof Error ? err.message : String(err)}`
    if (isQuotaError(err)) quotaExceeded = true
    console.error('[memory]', lastError)
  }

  /**
   * Builds the memory section for the AI request (same text for Groq and Gemini):
   * relevant memories, related past messages, and the latest work in the current project.
   * Low-relevance items are left out. Never throws: chat must work without memory.
   */
  async function contextFor(
    userId: string,
    project: string,
    query: string,
    opts: { conversationId?: string; isNewConversation?: boolean } = {},
  ): Promise<{ text: string; notice?: string; used: number }> {
    if (!store) return { text: '', used: 0 }
    try {
      const q = analyze(query)
      const [all, related, pastHits, recentConvs, projectLines] = await Promise.all([
        // No project selected = search all projects; a selected project only sees its own + global memories.
        store.listMemories(userId, project || null),
        store.searchMemories(userId, query, project, 10),
        searchPastMessages(userId, q, opts.conversationId),
        project && opts.isNewConversation ? store.listConversations(userId, project) : Promise.resolve([]),
        // Project status (selected project, or one named in the question). Failure here must not drop memories.
        projects.contextBlock(userId, project, query).catch((err) => (recordError('project context', err), [] as string[])),
      ])

      // 1) Memories scored by meaning (synonyms, concepts, keywords, DB trigram score).
      //    Sent: relevant ones, a few core profile facts, and this project's notes.
      const dbScore = new Map(related.map((r) => [r.id, Number(r.score) || 0]))
      const scored = all.map((m) => ({ m, score: relevance(q, m.content, m.type, dbScore.get(m.id) ?? 0) }))
      const picked = new Map<string, { m: Memory; score: number }>()
      for (const x of scored.filter((x) => x.score >= RELATED_SCORE).sort((a, b) => b.score - a.score).slice(0, 8)) picked.set(x.m.id, x)
      for (const x of scored.filter((x) => x.m.type === 'profile' || (x.m.type === 'preference' && x.m.importance >= 4)).slice(0, 4))
        if (!picked.has(x.m.id)) picked.set(x.m.id, x)
      if (project)
        for (const x of scored.filter((x) => x.m.project === project).sort((a, b) => b.score - a.score).slice(0, 6))
          if (!picked.has(x.m.id)) picked.set(x.m.id, x)
      // Most relevant first; within similar relevance the newest first, so conflicts resolve to the latest.
      const bucket = (s: number) => Math.round(s * 4)
      const memLines = [...picked.values()]
        .sort((a, b) => bucket(b.score) - bucket(a.score) || (b.m.updated_at ?? '').localeCompare(a.m.updated_at ?? ''))
        .map((x) => x.m)
        .map((m) => `- (${(m.updated_at ?? '').slice(0, 10) || '날짜 미상'}) ${m.project ? `[${m.project}] ` : ''}${m.content}`)

      // 2) Related past conversation snippets (other conversations only).
      const pastLines = pastHits.map((h) => `- (${String(h.created_at ?? '').slice(0, 10)}, ${h.title || '대화'}) ${h.role === 'user' ? '사용자' : 'JARVIS'}: ${h.content.slice(0, 160)}`)

      // 3) Project work restore: last exchange of the most recent other conversation in this project.
      const workLines: string[] = []
      const prev = recentConvs.find((c) => c.id !== opts.conversationId)
      if (prev) {
        const msgs = (await store.getMessages(userId, prev.id)).slice(-4)
        workLines.push(`(${String(prev.updated_at ?? '').slice(0, 10)}, ${prev.title || '대화'})`)
        for (const m of msgs) workLines.push(`- ${m.role === 'user' ? '사용자' : 'JARVIS'}: ${m.content.slice(0, 200)}`)
      }

      const sections: string[] = []
      let size = 0
      const add = (title: string, lines: string[], budget: number) => {
        const kept: string[] = []
        let used = 0
        for (const l of lines) {
          if (used + l.length > budget || size + l.length > CONTEXT_CHARS) break
          kept.push(l)
          used += l.length
          size += l.length
        }
        if (kept.length) sections.push(`${title}\n${kept.join('\n')}`)
        return kept.length
      }
      const used =
        add('[프로젝트 진행 상황] (추천은 제안일 뿐, 사용자 승인 전 실행 금지)', projectLines, 650) +
        add('[기억] 사용자에 대해 저장된 정보 (날짜가 최신인 것이 우선)', memLines, 1400) +
        add(`[이전 작업 맥락]${project ? ` 프로젝트: ${project}` : ''}`, workLines, 700) +
        add('[관련 과거 대화]', pastLines, 600)

      const notice = quotaExceeded ? 'Supabase 무료 사용량을 초과해 새 기억을 저장하지 못하고 있습니다. Supabase 대시보드를 확인하세요.' : undefined
      const header = project ? `현재 프로젝트: ${project}\n` : ''
      return { text: sections.length ? header + sections.join('\n\n') : '', notice, used }
    } catch (err) {
      recordError('context', err)
      return { text: '', used: 0 }
    }
  }

  /** Searches past messages by the question's key words (other conversations only). */
  async function searchPastMessages(userId: string, q: Query, currentConv?: string) {
    const words = searchTerms(q)
    if (!words.length) return []
    const results = await Promise.all(words.map((w) => store!.searchMessages(userId, w.replace(/[%_\\]/g, (c) => `\\${c}`))))
    const seen = new Set<string>()
    const hits: Awaited<ReturnType<Store['searchMessages']>> = []
    for (const h of results.flat()) {
      const k = `${h.conversation_id}:${h.content}`
      if (h.conversation_id === currentConv || seen.has(k)) continue
      seen.add(k)
      hits.push(h)
    }
    // Messages matching more key words first.
    const score = (c: string) => relevance(q, c, '')
    return hits
      .map((h) => ({ h, s: score(h.content) }))
      .filter((x) => x.s >= RELATED_SCORE)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4)
      .map((x) => x.h)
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
      const pctx = projects.enabled
        ? await projects.extractionContext(t.userId, t.project, t.userText).catch((err) => (recordError('project prompt', err), null))
        : null
      // One AI call extracts both memories and project info (no extra free-quota use).
      const raw = await generateJson(
        pctx ? EXTRACT_PROMPT + PROJECT_EXTRACT_RULES : EXTRACT_PROMPT,
        `[기존 관련 기억]\n${relatedText}\n\n${pctx ? pctx.text + '\n\n' : ''}[사용자]\n${t.userText.slice(0, 3000)}\n\n[비서]\n${t.reply.slice(0, 1500)}`,
      )
      if (pctx) await projects.apply(t.userId, t.project, raw, pctx).catch((err) => recordError('project apply', err))
      const ops = parseOps(raw, new Set(related.map((m) => m.id)))
      const intent = detectIntent(t.userText)
      for (const op of ops) await applyOp(t.userId, t.project, convId, op, intent)
      if (ops.length) console.log(`[memory] ${t.userId}: ${ops.map((o) => o.op).join(', ')}`)
      quotaExceeded = false
    } catch (err) {
      recordError('extract', err)
    }
  }

  async function applyOp(userId: string, project: string, convId: string | null, op: Op, intent: Intent) {
    if (!store) return
    // Existing memories are never deleted or overwritten unless the user clearly asked for it.
    if (op.op === 'delete') {
      if (intent.forget) await store.deleteMemory(userId, op.id)
      return
    }
    if (op.op === 'update') {
      if (intent.correction) await store.updateMemory(userId, op.id, { content: op.content, ...(op.importance ? { importance: op.importance } : {}) })
      else await addNew(userId, project, convId, { op: 'add', type: 'fact', content: op.content, importance: op.importance ?? 3 }, intent)
      return
    }
    const candidates = await store.searchMemories(userId, op.content, project, 3)
    // Same meaning already stored: keep it (only raise importance).
    const same = candidates.find((m) => m.type === op.type && m.score >= SAME_SCORE)
    if (same) {
      if (same.importance < op.importance) await store.updateMemory(userId, same.id, { importance: op.importance })
      return
    }
    // Similar but different (e.g. a changed fact): replace only if the user said it changed.
    // When the user says something changed, a looser match on the same type is enough.
    const similar = candidates.find((m) => m.type === op.type && m.score >= (intent.correction ? CORRECTION_SCORE : DUPLICATE_SCORE))
    if (similar && intent.correction) {
      await store.updateMemory(userId, similar.id, { content: op.content, importance: Math.max(similar.importance, op.importance) })
      return
    }
    // Otherwise keep both; the newer one wins at read time (sorted by date).
    await addNew(userId, project, convId, op, intent)
  }

  async function addNew(userId: string, project: string, convId: string | null, op: Extract<Op, { op: 'add' }>, intent: Intent) {
    if (!store) return
    const explicit = intent.remember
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

  return { enabled: Boolean(store), contextFor, afterTurn, router, projectStore, db }
}
