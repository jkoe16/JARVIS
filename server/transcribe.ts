/** POST /api/transcribe: a short recording (WAV) to Korean text, for clients without their own speech recognition (the phone app). */
import express, { Router } from 'express'

// Free-tier speech model. Fixed in code on purpose, like the chat models.
const MODEL = 'whisper-large-v3-turbo'
const URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const HINTS = '자비스, 일정, 메일, 할 일, 알림, 날씨, 브리핑'

export function transcribeRouter(apiKey: string, request: typeof fetch = fetch) {
  const router = Router()
  // 30 seconds of 16 kHz mono WAV is just under 1 MB. Nothing is stored.
  router.post('/transcribe', express.raw({ type: 'audio/wav', limit: '1500kb' }), async (req, res) => {
    const audio: unknown = req.body
    if (!Buffer.isBuffer(audio) || audio.length < 1000 || audio.toString('latin1', 0, 4) !== 'RIFF') {
      res.status(400).json({ error: '녹음이 없거나 형식이 다릅니다.' })
      return
    }
    if (!apiKey) {
      res.status(503).json({ error: '받아쓰기를 쓸 수 없습니다 (GROQ_API_KEY 없음).' })
      return
    }
    try {
      const form = new FormData()
      form.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'voice.wav')
      form.set('model', MODEL)
      form.set('language', 'ko')
      form.set('prompt', HINTS)
      form.set('temperature', '0')
      const out = await request(URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(30_000) })
      if (!out.ok) {
        console.error('[transcribe]', out.status)
        res.status(502).json({ error: out.status === 429 ? '무료 받아쓰기 사용량을 다 썼습니다. 잠시 후 다시 시도하세요.' : '받아쓰기에 실패했습니다.' })
        return
      }
      const { text } = (await out.json()) as { text?: string }
      res.json({ text: (text ?? '').trim().slice(0, 500) })
    } catch (err) {
      console.error('[transcribe]', err instanceof Error ? err.name : err)
      res.status(502).json({ error: '받아쓰기 서버에 연결할 수 없습니다.' })
    }
  })
  return router
}
