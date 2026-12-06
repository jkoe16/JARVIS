export type Role = 'user' | 'assistant'
export type Message = { role: Role; content: string }

export const authHeaders = (): Record<string, string> => ({ 'x-access-token': getToken() })

const TOKEN_KEY = 'jarvis.accessToken'
export const getToken = () => localStorage.getItem(TOKEN_KEY) ?? ''
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t)

export class ChatError extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'notice'; text: string }
  | { type: 'error'; error: string }
  | { type: 'done'; provider?: string }

/** Streams the assistant reply; calls onText for each chunk. Throws ChatError on failure. */
export async function streamChat(
  messages: Message[],
  onText: (chunk: string) => void,
  signal: AbortSignal,
  context: { conversationId: string; project: string },
): Promise<string | undefined> {
  let res: Response
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': getToken() },
      body: JSON.stringify({ messages, ...context }),
      signal,
    })
  } catch (e) {
    if (signal.aborted) throw e
    throw new ChatError('서버에 연결할 수 없습니다. 네트워크를 확인하세요.')
  }

  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => null)
    throw new ChatError(data?.error ?? `요청 실패 (${res.status})`, res.status)
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let notice: string | undefined
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += value
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      if (!part.startsWith('data: ')) continue
      const ev = JSON.parse(part.slice(6)) as StreamEvent
      if (ev.type === 'text') onText(ev.text)
      else if (ev.type === 'notice') notice = notice ? `${notice}\n${ev.text}` : ev.text
      else if (ev.type === 'error') throw new ChatError(ev.error)
      else if (ev.type === 'done') return notice
    }
  }
  throw new ChatError('응답이 중간에 끊겼습니다. 다시 시도하세요.')
}
