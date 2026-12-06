import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import Anthropic from '@anthropic-ai/sdk'

const PORT = Number(process.env.PORT) || 3001
const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5'
const ACCESS_TOKEN = process.env.APP_ACCESS_TOKEN || ''
const MAX_MESSAGES = 40
const MAX_CHARS = 8000

const SYSTEM_PROMPT = `너는 JARVIS, 사용자의 개인 AI 비서다.
- 기본적으로 한국어로, 사용자가 다른 언어를 쓰면 그 언어로 답한다.
- 정중하고 간결하게, 핵심부터 답한다.
- 모르는 것은 추측하지 말고 모른다고 말한다.
- 너는 현재 대화만 할 수 있다. 일정 등록, 파일 수정, 외부 전송 같은 실제 작업은 실행할 수 없으므로 실행했다고 말하지 않는다.`

// API key is read from the server environment only (ANTHROPIC_API_KEY); never sent to the browser.
const client = new Anthropic()

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '1mb' }))

type ChatMessage = { role: 'user' | 'assistant'; content: string }

function validate(body: unknown): ChatMessage[] | string {
  const messages = (body as { messages?: unknown })?.messages
  if (!Array.isArray(messages) || messages.length === 0) return '메시지가 없습니다.'
  if (messages.length > MAX_MESSAGES) return `대화가 너무 깁니다 (최대 ${MAX_MESSAGES}개).`
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string')
      return '잘못된 메시지 형식입니다.'
    if (!m.content.trim()) return '빈 메시지는 보낼 수 없습니다.'
    if (m.content.length > MAX_CHARS) return `메시지가 너무 깁니다 (최대 ${MAX_CHARS}자).`
  }
  if (messages[messages.length - 1].role !== 'user') return '마지막 메시지는 사용자 메시지여야 합니다.'
  return messages.map((m: ChatMessage) => ({ role: m.role, content: m.content }))
}

app.use('/api', (req, res, next) => {
  if (ACCESS_TOKEN && req.get('x-access-token') !== ACCESS_TOKEN) {
    res.status(401).json({ error: '접근 권한이 없습니다. 액세스 토큰을 확인하세요.' })
    return
  }
  next()
})

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, model: MODEL, apiKeyConfigured: Boolean(process.env.ANTHROPIC_API_KEY) })
})

app.post('/api/chat', async (req, res) => {
  const result = validate(req.body)
  if (typeof result === 'string') {
    res.status(400).json({ error: result })
    return
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: '서버에 ANTHROPIC_API_KEY가 설정되지 않았습니다.' })
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`)

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: result,
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  })
  res.on('close', () => {
    if (!res.writableFinished) stream.abort()
  })
  stream.on('text', (text) => send({ type: 'text', text }))

  try {
    const final = await stream.finalMessage()
    if (final.stop_reason === 'refusal') send({ type: 'error', error: '이 요청에는 답변할 수 없습니다.' })
    else if (final.stop_reason === 'max_tokens') send({ type: 'notice', text: '답변이 길어 중간에 잘렸습니다.' })
    send({ type: 'done' })
  } catch (err) {
    if (stream.aborted) return
    console.error('[chat]', err)
    send({ type: 'error', error: describeError(err) })
  }
  res.end()
})

function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return 'API 키가 올바르지 않습니다.'
  if (err instanceof Anthropic.RateLimitError) return '요청이 많습니다. 잠시 후 다시 시도하세요.'
  if (err instanceof Anthropic.BadRequestError) return '요청을 처리할 수 없습니다.'
  if (err instanceof Anthropic.APIConnectionError) return 'AI 서버에 연결할 수 없습니다.'
  if (err instanceof Anthropic.APIError) return `AI 서버 오류가 발생했습니다 (${err.status ?? '알 수 없음'}).`
  return '알 수 없는 오류가 발생했습니다.'
}

// Production: serve the built client.
const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist')
app.use(express.static(distDir))
app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(distDir, 'index.html')))

app.listen(PORT, () => console.log(`JARVIS server listening on :${PORT}`))
