import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { ApiError, GoogleGenAI } from '@google/genai'

const PORT = Number(process.env.PORT) || 3001
const ACCESS_TOKEN = process.env.APP_ACCESS_TOKEN || ''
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
- 너는 현재 대화만 할 수 있다. 일정 등록, 파일 수정, 외부 전송 같은 실제 작업은 실행할 수 없으므로 실행했다고 말하지 않는다.`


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
type Provider = {
  name: string
  enabled: boolean
  blockedUntil: number
  run: (messages: ChatMessage[], emit: Emit, signal: AbortSignal) => Promise<void>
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
function withModels(list: string[], fn: (model: string, messages: ChatMessage[], emit: Emit, signal: AbortSignal) => Promise<void>) {
  let start = 0
  return async (messages: ChatMessage[], emit: Emit, signal: AbortSignal) => {
    for (let i = start; i < list.length; i++) {
      try {
        await fn(list[i], messages, emit, signal)
        start = i
        return
      } catch (err) {
        if (!(err instanceof ProviderError && err.status === 404) || i === list.length - 1) throw err
        console.warn(`[model] ${list[i]} not found, trying ${list[i + 1]}`)
      }
    }
  }
}

async function runGemini(model: string, messages: ChatMessage[], emit: Emit, signal: AbortSignal) {
  try {
    const stream = await gemini!.models.generateContentStream({
      model,
      contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      config: { systemInstruction: SYSTEM_PROMPT, abortSignal: signal },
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

async function runGroq(model: string, messages: ChatMessage[], emit: Emit, signal: AbortSignal) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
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

type ChatMessage = { role: 'user' | 'assistant'; content: string }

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

app.use('/api', (req, res, next) => {
  if (ACCESS_TOKEN && req.get('x-access-token') !== ACCESS_TOKEN) {
    res.status(401).json({ error: '접근 권한이 없습니다. 액세스 토큰을 확인하세요.' })
    return
  }
  next()
})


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

app.post('/api/chat', async (req, res) => {
  const result = validate(req.body)
  if (typeof result === 'string') {
    res.status(400).json({ error: result })
    return
  }
  const active = providers.filter((p) => p.enabled)
  if (active.length === 0) {
    res.status(500).json({ error: '사용 가능한 AI가 없습니다. Render 환경변수(GROQ_API_KEY, GEMINI_API_KEY)를 확인하세요.' })
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  let sentText = false
  const emit: Emit = (data) => {
    if ((data as { type: string }).type === 'text') sentText = true
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }

  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) controller.abort()
  })

  // Try providers in order; skip one whose free quota recently ran out.
  // Fall back only if nothing was streamed yet, so a reply is never mixed from two AIs.
  const now = Date.now()
  const order = [...active.filter((p) => p.blockedUntil <= now), ...active.filter((p) => p.blockedUntil > now)]
  let lastErr: unknown
  for (const p of order) {
    if (!p.enabled) continue
    // Per-provider signal: aborted by the client disconnecting or by no first token in time.
    const attempt = new AbortController()
    const onClientAbort = () => attempt.abort()
    controller.signal.addEventListener('abort', onClientAbort)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      attempt.abort()
    }, FIRST_TOKEN_TIMEOUT_MS)
    const emitAndClear: Emit = (data) => {
      clearTimeout(timer)
      emit(data)
    }
    try {
      await p.run(result, emitAndClear, attempt.signal)
      emit({ type: 'done' })
      res.end()
      return
    } catch (rawErr) {
      if (controller.signal.aborted) return
      const err = timedOut ? new ProviderError(504, 'first token timeout') : rawErr
      console.error(`[chat:${p.name}]`, err instanceof ProviderError ? `${err.status} ${err.message.slice(0, 300)}` : err)
      lastErr = err
      if (err instanceof ProviderError && isAuthError(err)) {
        // Wrong key or settings: disable instead of retrying on every request.
        p.enabled = false
        console.error(`[chat:${p.name}] disabled: check the API key in the environment variables`)
      }
      if (err instanceof ProviderError && err.status === 429) p.blockedUntil = Date.now() + QUOTA_COOLDOWN_MS
      if (sentText) break
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onClientAbort)
    }
  }
  emit({ type: 'error', error: describeError(lastErr) })
  res.end()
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
