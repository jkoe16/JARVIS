import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createHash } from 'node:crypto'
import { ApiError, GoogleGenAI } from '@google/genai'
import { createMemory, type ChatMessage } from './memory.js'
import { createActions, seoulNow } from './actions.js'
import { createConnectors } from './connectors/router.js'
import { fallbackReminderStore, reminderTools, remindersRouter, supabaseReminderStore } from './reminders.js'
import { weatherTools } from './weather.js'
import { transcribeRouter } from './transcribe.js'

const PORT = Number(process.env.PORT) || 3001
// One or more comma-separated tokens; each token is a separate user with separate memories.
const ACCESS_TOKENS = (process.env.APP_ACCESS_TOKEN || '').split(',').map((t) => t.trim()).filter(Boolean)
const MAX_MESSAGES = 200
const MAX_CHARS = 8000
// History sent to the AI is trimmed to the most recent messages within this budget,
// so long conversations stay under the free tiers' token-per-minute limits.
const MAX_CONTEXT_CHARS = 6000
const FIRST_TOKEN_TIMEOUT_MS = 20_000

const SYSTEM_PROMPT = `너는 JARVIS, 사용자의 개인 AI 비서다.
- 기본적으로 한국어로, 사용자가 다른 언어를 쓰면 그 언어로 답한다.
- 정중하고 간결하게, 핵심부터 답한다.
- 모르는 것은 추측하지 말고 모른다고 말한다.
- 대화 답변에서는 일정 등록, 파일 수정, 외부 전송 같은 실제 작업을 직접 실행하지 못하므로 실행했다고 말하지 않는다. (연결된 앱의 작업은 별도의 작업 실행 엔진이 사용자 승인을 받아 처리한다.)
- 날짜·요일·시간 질문은 아래 [지금]을 기준으로 답한다.
- 아래의 [기억], [이전 작업 맥락], [관련 과거 대화]는 저장된 과거 정보다. 지금 질문과 관련 있을 때만 자연스럽게 활용하고, 관련 없으면 언급하지 않는다.
- 사용자의 개인 정보, 과거 대화, 프로젝트 진행 상황이 위 정보에 없으면 추측하거나 지어내지 말고 "기억에 없다"고 말한다.
- 기억끼리 내용이 다르면 날짜가 최신인 것을 따르고, 중요한 내용이면 사용자에게 확인한다.
- [프로젝트 진행 상황]이 있으면 현재 결정과 과거 결정(변경됨)을 구분해서 말하고, 프로젝트를 다시 시작하면 마지막 작업과 남은 작업을 먼저 짧게 안내한다.
- 다음 작업은 추천만 한다. 사용자가 승인하기 전에는 어떤 작업도 실행했다고 말하지 않는다.
- 사용자가 무언가를 기억하거나 잊어 달라고 하면, 대화가 끝난 뒤 자동으로 반영된다고 짧게 답한다.`


// API keys are read from the server environment only; never sent to the browser.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || ''
// Free-tier models only, tried in order when one is not found (404).
// Fixed in code on purpose: no env override, so a paid model can never be selected.
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite']
const GROQ_API_KEY = process.env.GROQ_API_KEY || ''
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000

const gemini = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null

type Emit = (data: object) => void
type GenRequest = { system: string; messages: ChatMessage[]; json?: boolean }
type Provider = {
  name: string
  enabled: boolean
  blockedUntil: number
  run: (req: GenRequest, emit: Emit, signal: AbortSignal) => Promise<void>
}

/** Error with an HTTP status, so quota errors (429) can trigger fallback. */
class ProviderError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function finishNotice(emit: Emit, reason: string | undefined) {
  if (reason === 'SAFETY' || reason === 'PROHIBITED_CONTENT' || reason === 'content_filter')
    emit({ type: 'error', error: '이 요청에는 답변할 수 없습니다.' })
  else if (reason === 'MAX_TOKENS' || reason === 'length') emit({ type: 'notice', text: '답변이 길어 중간에 잘렸습니다.' })
}

/** Runs `fn` with the first model that exists; remembers which one worked. */
function withModels(list: string[], fn: (model: string, req: GenRequest, emit: Emit, signal: AbortSignal) => Promise<void>) {
  let start = 0
  return async (req: GenRequest, emit: Emit, signal: AbortSignal) => {
    for (let i = start; i < list.length; i++) {
      try {
        await fn(list[i], req, emit, signal)
        start = i
        return
      } catch (err) {
        if (!(err instanceof ProviderError && err.status === 404) || i === list.length - 1) throw err
        console.warn(`[model] ${list[i]} not found, trying ${list[i + 1]}`)
      }
    }
  }
}

async function runGemini(model: string, { system, messages, json }: GenRequest, emit: Emit, signal: AbortSignal) {
  try {
    const stream = await gemini!.models.generateContentStream({
      model,
      contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      config: { systemInstruction: system, abortSignal: signal, ...(json ? { responseMimeType: 'application/json' } : {}) },
    })
    let finish: string | undefined
    for await (const chunk of stream) {
      if (chunk.text) emit({ type: 'text', text: chunk.text })
      finish = chunk.candidates?.[0]?.finishReason ?? finish
    }
    finishNotice(emit, finish)
  } catch (err) {
    if (err instanceof ApiError) throw new ProviderError(err.status, err.message)
    throw err
  }
}

async function runGroq(model: string, { system, messages, json }: GenRequest, emit: Emit, signal: AbortSignal) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'system', content: system }, ...messages],
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    }),
    signal,
  })
  if (!res.ok || !res.body) throw new ProviderError(res.status, await res.text().catch(() => ''))

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let finish: string | undefined
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += value
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
      const choice = JSON.parse(line.slice(6)).choices?.[0]
      if (choice?.delta?.content) emit({ type: 'text', text: choice.delta.content })
      finish = choice?.finish_reason ?? finish
    }
  }
  finishNotice(emit, finish)
}

const providers: Provider[] = [
  { name: 'groq', enabled: Boolean(GROQ_API_KEY), blockedUntil: 0, run: withModels(GROQ_MODELS, runGroq) },
  { name: 'gemini', enabled: Boolean(GEMINI_API_KEY), blockedUntil: 0, run: withModels(GEMINI_MODELS, runGemini) },
]


const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '1mb' }))

function validate(body: unknown): ChatMessage[] | string {
  const messages = (body as { messages?: unknown })?.messages
  if (!Array.isArray(messages) || messages.length === 0) return '메시지가 없습니다.'
  if (messages.length > MAX_MESSAGES) return `대화가 너무 깁니다 (최대 ${MAX_MESSAGES}개). 새 대화를 시작하세요.`
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string')
      return '잘못된 메시지 형식입니다.'
    if (!m.content.trim()) return '빈 메시지는 보낼 수 없습니다.'
    if (m.content.length > MAX_CHARS) return `메시지가 너무 깁니다 (최대 ${MAX_CHARS}자).`
  }
  if (messages[messages.length - 1].role !== 'user') return '마지막 메시지는 사용자 메시지여야 합니다.'
  return trimHistory(messages.map((m: ChatMessage) => ({ role: m.role, content: m.content })))
}

/** Keeps the newest messages within MAX_CONTEXT_CHARS; always starts with a user message. */
function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  let total = 0
  let start = messages.length - 1
  for (let i = messages.length - 1; i >= 0; i--) {
    total += messages[i].content.length
    if (total > MAX_CONTEXT_CHARS && i < messages.length - 1) break
    start = i
  }
  while (start < messages.length - 1 && messages[start].role !== 'user') start++
  return messages.slice(start)
}

/**
 * Stable per-token user id, so each token's data stays separate.
 * No tokens configured = single 'default' user. The FIRST token is also the 'default' user, so adding
 * a token later keeps the memories saved before any token was set; other tokens get their own id.
 */
function userIdFor(token: string) {
  if (!ACCESS_TOKENS.length || token === ACCESS_TOKENS[0]) return 'default'
  return 'u_' + createHash('sha256').update(token).digest('hex').slice(0, 24)
}

// Before the access check: the host calls this without a token, and a 401 here keeps a deploy from ever going live.
app.get('/api/health', (_req, res) => {
  const now = Date.now()
  res.json({
    ok: true,
    providers: providers.map((p) => ({
      name: p.name,
      status: !p.enabled ? 'disabled' : p.blockedUntil > now ? 'quota_cooldown' : 'ready',
    })),
  })
})

app.use('/api', (req, res, next) => {
  const token = req.get('x-access-token') || ''
  if (ACCESS_TOKENS.length && !ACCESS_TOKENS.includes(token)) {
    res.status(401).json({ error: '접근 권한이 없습니다. 액세스 토큰을 확인하세요.' })
    return
  }
  res.locals.userId = userIdFor(token)
  next()
})


/**
 * Runs the request on the first available provider (Groq, then Gemini).
 * Falls back on quota (429), server errors, timeouts or unknown models, but only
 * if nothing was emitted yet, so one reply never mixes two AIs. Returns the provider used.
 */
async function generate(req: GenRequest, emit: Emit, signal: AbortSignal): Promise<string> {
  const now = Date.now()
  const active = providers.filter((p) => p.enabled)
  const order = [...active.filter((p) => p.blockedUntil <= now), ...active.filter((p) => p.blockedUntil > now)]
  let lastErr: unknown = new ProviderError(503, 'no provider available')
  let sentText = false
  for (const p of order) {
    if (!p.enabled) continue
    // Per-provider signal: aborted by the caller or by no first token in time.
    const attempt = new AbortController()
    const onAbort = () => attempt.abort()
    signal.addEventListener('abort', onAbort)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      attempt.abort()
    }, FIRST_TOKEN_TIMEOUT_MS)
    const tracked: Emit = (data) => {
      clearTimeout(timer)
      if ((data as { type: string }).type === 'text') sentText = true
      emit(data)
    }
    try {
      await p.run(req, tracked, attempt.signal)
      return p.name
    } catch (rawErr) {
      if (signal.aborted) throw rawErr
      const err = timedOut ? new ProviderError(504, 'first token timeout') : rawErr
      console.error(`[ai:${p.name}]`, err instanceof ProviderError ? `${err.status} ${err.message.slice(0, 300)}` : err)
      lastErr = err
      if (err instanceof ProviderError && isAuthError(err)) {
        // Wrong key or settings: disable instead of retrying on every request.
        p.enabled = false
        console.error(`[ai:${p.name}] disabled: check the API key in the environment variables`)
      }
      if (err instanceof ProviderError && err.status === 429) p.blockedUntil = Date.now() + QUOTA_COOLDOWN_MS
      if (sentText) break
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }
  throw lastErr
}

/** Non-streaming JSON helper used by memory extraction (same providers, same fallback). */
async function generateJson(system: string, user: string): Promise<string> {
  let out = ''
  await generate({ system, messages: [{ role: 'user', content: user }], json: true }, (d) => {
    const ev = d as { type: string; text?: string }
    if (ev.type === 'text') out += ev.text
  }, new AbortController().signal)
  return out
}

const memory = createMemory(generateJson)
app.use('/api', transcribeRouter(GROQ_API_KEY)) // after the access check, like everything else
app.use('/api', memory.router)
// App connector manager (separate module; in-memory state, no DB). Most apps are listed as 'planned' only.
// RENDER is set by the host: there, no access token means anyone with the address can use the server.
const connectors = createConnectors({ db: memory.db, openToPublic: !ACCESS_TOKENS.length && Boolean(process.env.RENDER) })
// Task execution engine: allowlisted project tools + capabilities of connected apps (Gmail...); changes need approval.
// Reminders: saved by the task engine (approved), fired by the open page (notification + voice).
const reminders = fallbackReminderStore(memory.db ? supabaseReminderStore(memory.db) : null)
const actions = createActions({ store: memory.projectStore, db: memory.db, generateJson, describeError, connectors: connectors.manager, extraTools: [...reminderTools(reminders), ...weatherTools()] })
app.use(['/api/actions', '/api/connectors'], connectors.autoConnect)
app.use('/api', actions.router)
app.use('/api', remindersRouter(reminders))
app.use('/api', connectors.router)
app.use(connectors.publicRouter) // /oauth/{google,kakao}/callback (outside /api: the login page redirects without the app token)

app.post('/api/chat', async (req, res) => {
  const result = validate(req.body)
  if (typeof result === 'string') {
    res.status(400).json({ error: result })
    return
  }
  if (!providers.some((p) => p.enabled)) {
    res.status(500).json({ error: '사용 가능한 AI가 없습니다. Render 환경변수(GROQ_API_KEY, GEMINI_API_KEY)를 확인하세요.' })
    return
  }
  const userId: string = res.locals.userId
  const project = typeof req.body.project === 'string' ? req.body.project.trim().slice(0, 60) : ''
  const conversationId = typeof req.body.conversationId === 'string' ? req.body.conversationId : ''
  const userText = result[result.length - 1].content

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  let reply = ''
  const emit: Emit = (data) => {
    const ev = data as { type: string; text?: string }
    if (ev.type === 'text') reply += ev.text
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }

  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) controller.abort()
  })

  // Same memories go to whichever AI answers, so switching AI keeps the context.
  const ctx = await memory.contextFor(userId, project, userText, { conversationId, isNewConversation: result.length === 1 })
  if (ctx.notice) emit({ type: 'notice', text: ctx.notice })
  // The server runs in UTC; the user is in Seoul, so the AI gets today's date and time here.
  const base = `${SYSTEM_PROMPT}\n\n[지금] ${seoulNow(new Date())}, Asia/Seoul`
  const system = ctx.text ? `${base}\n\n${ctx.text}` : base

  try {
    const provider = await generate({ system, messages: result }, emit, controller.signal)
    emit({ type: 'done', provider })
    res.end()
    // Save the new turn and extract memories after the reply is sent.
    void memory.afterTurn({ userId, project, conversationId, userText, reply, provider })
  } catch (err) {
    if (controller.signal.aborted) return
    emit({ type: 'error', error: describeError(err) })
    res.end()
  }
})

function isAuthError(err: ProviderError) {
  return err.status === 401 || err.status === 403 || (err.status === 400 && /api[ _-]?key/i.test(err.message))
}

function describeError(err: unknown): string {
  if (err instanceof ProviderError) {
    if (isAuthError(err)) return 'API 키가 올바르지 않습니다. Render 환경변수를 확인하세요.'
    if (err.status === 429) return '모든 무료 AI의 사용량을 다 썼습니다. 잠시 후 다시 시도하세요.'
    if (err.status === 504) return 'AI 응답이 너무 늦습니다. 잠시 후 다시 시도하세요.'
    return `AI 서버 오류가 발생했습니다 (${err.status}).`
  }
  if (err instanceof TypeError) return 'AI 서버에 연결할 수 없습니다.'
  return '알 수 없는 오류가 발생했습니다.'
}

// Production: serve the built client.
const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist')
app.use(express.static(distDir))
app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(distDir, 'index.html')))

app.listen(PORT, () => console.log(`JARVIS server listening on :${PORT}`))
