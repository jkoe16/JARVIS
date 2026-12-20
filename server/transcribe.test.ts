import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { transcribeRouter } from './transcribe.js'

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(2000)])

async function post(body: Buffer, key: string, answer: () => Response) {
  const sent: { url: string; form: FormData; auth: string }[] = []
  const app = express()
  app.use('/api', transcribeRouter(key, (async (url: string, init: RequestInit) => {
    sent.push({ url, form: init.body as FormData, auth: (init.headers as Record<string, string>).Authorization })
    return answer()
  }) as unknown as typeof fetch))
  const server = app.listen(0)
  await once(server, 'listening')
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/transcribe`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(body) })
  const json = (await res.json()) as { text?: string; error?: string }
  server.close()
  return { status: res.status, json, sent }
}

test('녹음을 한국어로 받아쓴다', async () => {
  const { status, json, sent } = await post(WAV, 'k', () => Response.json({ text: ' 내일 일정 알려 줘 ' }))
  assert.equal(status, 200)
  assert.deepEqual(json, { text: '내일 일정 알려 줘' })
  assert.equal(sent[0].form.get('language'), 'ko')
  assert.equal((sent[0].form.get('file') as File).size, WAV.length)
  assert.equal(sent[0].auth, 'Bearer k')
})

test('녹음이 아니거나 키가 없으면 밖으로 보내지 않는다', async () => {
  const bad = await post(Buffer.alloc(3000), 'k', () => Response.json({}))
  assert.deepEqual([bad.status, bad.sent.length], [400, 0])
  const noKey = await post(WAV, '', () => Response.json({}))
  assert.deepEqual([noKey.status, noKey.sent.length], [503, 0])
})

test('한도를 넘으면 이유를 말하고 열쇠나 원문 오류는 내보내지 않는다', async () => {
  const { status, json } = await post(WAV, 'secret-key', () => new Response('secret-key quota', { status: 429 }))
  assert.equal(status, 502)
  assert.match(json.error!, /사용량/)
  assert.doesNotMatch(JSON.stringify(json), /secret-key/)
})
