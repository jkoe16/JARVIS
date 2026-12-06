import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ChatError, setToken, streamChat, type Message } from './lib/chat'
import MemoryPanel from './MemoryPanel'

const PROJECT_KEY = 'jarvis.project'

const SUGGESTIONS = ['오늘 할 일을 정리하는 방법을 알려줘', '이메일 초안 작성을 도와줘', '간단한 업무 보고서 형식을 만들어줘']

function Orb({ active, size = 'lg' }: { active?: boolean; size?: 'sm' | 'lg' }) {
  const box = size === 'lg' ? 'h-28 w-28 sm:h-36 sm:w-36' : 'h-9 w-9'
  return (
    <div className={`relative ${box} shrink-0`} aria-hidden>
      <div className="absolute inset-0 rounded-full border border-cyan-400/40 animate-spin-slow [border-top-color:rgb(34_211_238)]" />
      <div className="absolute inset-[15%] rounded-full border border-dashed border-sky-400/50 animate-spin-rev" />
      <div
        className={`absolute inset-[34%] rounded-full bg-gradient-to-br from-cyan-300 to-sky-500 shadow-[0_0_30px_rgb(34_211_238/0.7)] ${active ? 'animate-pulse-glow' : ''}`}
      />
    </div>
  )
}

export default function App() {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needToken, setNeedToken] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [conversationId, setConversationId] = useState<string>(() => crypto.randomUUID())
  const [project, setProject] = useState(() => localStorage.getItem(PROJECT_KEY) ?? '')
  const [panelOpen, setPanelOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, loading])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  async function send(text: string) {
    const content = text.trim()
    if (!content || loading) return
    const history: Message[] = [...messages, { role: 'user', content }]
    setMessages([...history, { role: 'assistant', content: '' }])
    setInput('')
    setError(null)
    setLoading(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const notice = await streamChat(
        history,
        (chunk) =>
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            next[next.length - 1] = { ...last, content: last.content + chunk }
            return next
          }),
        ctrl.signal,
        { conversationId, project },
      )
      if (notice) setError(notice)
    } catch (e) {
      if (ctrl.signal.aborted) return
      // Drop the empty assistant bubble and restore the input so the user can retry.
      setMessages((prev) => (prev[prev.length - 1]?.content ? prev : prev.slice(0, -2)))
      if (e instanceof ChatError && e.status === 401) setNeedToken(true)
      setInput((cur) => cur || content)
      setError(e instanceof Error ? e.message : '알 수 없는 오류가 발생했습니다.')
    } finally {
      setLoading(false)
      abortRef.current = null
    }
  }

  function stop() {
    abortRef.current?.abort()
    setMessages((prev) => (prev[prev.length - 1]?.content ? prev : prev.slice(0, -2)))
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault()
    send(input)
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      send(input)
    }
  }

  function reset() {
    abortRef.current?.abort()
    setMessages([])
    setError(null)
    setConversationId(crypto.randomUUID())
  }

  function changeProject(p: string) {
    setProject(p)
    localStorage.setItem(PROJECT_KEY, p)
  }

  const empty = messages.length === 0

  return (
    <div className="relative flex h-dvh flex-col">
      <div className="grid-overlay pointer-events-none fixed inset-0" />
      <MemoryPanel
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        project={project}
        onProjectChange={changeProject}
        onOpenConversation={(id, p, msgs) => {
          abortRef.current?.abort()
          setConversationId(id)
          changeProject(p)
          setMessages(msgs)
          setError(null)
          setPanelOpen(false)
        }}
      />

      <header className="relative z-10 flex items-center justify-between border-b border-cyan-400/10 bg-navy-950/60 px-4 py-3 backdrop-blur-md sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <div className="flex items-center gap-3">
          <Orb size="sm" active={loading} />
          <div>
            <h1 className="bg-gradient-to-r from-cyan-300 to-sky-400 bg-clip-text text-lg font-semibold tracking-[0.3em] text-transparent">
              JARVIS
            </h1>
            <p className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <span className={`h-1.5 w-1.5 rounded-full ${loading ? 'bg-amber-300' : 'bg-teal-400'}`} />
              {loading ? '응답 생성 중' : '온라인'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {project && <span className="hidden max-w-[10rem] truncate rounded-md bg-sky-500/15 px-2 py-1 text-[11px] text-sky-200 sm:inline">{project}</span>}
          <button
            onClick={() => setPanelOpen(true)}
            className="rounded-lg border border-cyan-400/20 px-3 py-1.5 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10"
          >
            기억
          </button>
          {!empty && (
            <button
              onClick={reset}
              className="rounded-lg border border-cyan-400/20 px-3 py-1.5 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10"
            >
              새 대화
            </button>
          )}
        </div>
      </header>

      <main className="relative z-10 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6 sm:px-6">
          {empty ? (
            <div className="flex flex-col items-center pt-[8vh] text-center">
              <Orb />
              <h2 className="mt-8 text-2xl font-light text-slate-100 sm:text-3xl">무엇을 도와드릴까요?</h2>
              <p className="mt-2 text-sm text-slate-400">JARVIS가 대기 중입니다.</p>
              <div className="mt-8 grid w-full gap-2 sm:grid-cols-3">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    onClick={() => send(s)}
                    className="rounded-xl border border-cyan-400/15 bg-navy-900/60 px-4 py-3 text-left text-sm text-slate-300 transition hover:border-cyan-300/40 hover:bg-navy-800/80 hover:text-cyan-100"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) =>
              m.role === 'user' ? (
                <div key={i} className="flex justify-end">
                  <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-gradient-to-br from-sky-600 to-cyan-600 px-4 py-2.5 text-[15px] leading-relaxed text-white shadow-lg shadow-cyan-900/30">
                    {m.content}
                  </div>
                </div>
              ) : (
                <div key={i} className="flex gap-3">
                  <div className="mt-1 hidden sm:block">
                    <Orb size="sm" active={loading && i === messages.length - 1} />
                  </div>
                  <div className="min-w-0 max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border border-cyan-400/15 bg-navy-900/70 px-4 py-2.5 text-[15px] leading-relaxed text-slate-200 backdrop-blur">
                    {m.content || (
                      <span className="inline-flex gap-1 py-1" aria-label="응답 대기 중">
                        <span className="h-2 w-2 animate-bounce rounded-full bg-cyan-300 [animation-delay:-0.3s]" />
                        <span className="h-2 w-2 animate-bounce rounded-full bg-cyan-300 [animation-delay:-0.15s]" />
                        <span className="h-2 w-2 animate-bounce rounded-full bg-cyan-300" />
                      </span>
                    )}
                  </div>
                </div>
              ),
            )
          )}
          <div ref={endRef} />
        </div>
      </main>

      <footer className="relative z-10 border-t border-cyan-400/10 bg-navy-950/70 px-4 pt-3 backdrop-blur-md sm:px-6 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto w-full max-w-3xl">
          {error && (
            <div role="alert" className="mb-2 flex items-start justify-between gap-3 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
              <span>{error}</span>
              <button onClick={() => setError(null)} className="text-rose-300 hover:text-white" aria-label="닫기">
                ✕
              </button>
            </div>
          )}
          {needToken && (
            <form
              className="mb-2 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                setToken(tokenInput.trim())
                setNeedToken(false)
                setError(null)
              }}
            >
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="액세스 토큰 입력"
                className="flex-1 rounded-lg border border-cyan-400/20 bg-navy-900 px-3 py-2 text-sm outline-none focus:border-cyan-300/60"
              />
              <button className="rounded-lg bg-cyan-500 px-3 py-2 text-sm font-medium text-navy-950">저장</button>
            </form>
          )}
          <form
            onSubmit={onSubmit}
            className="flex items-end gap-2 rounded-2xl border border-cyan-400/20 bg-navy-900/80 p-2 shadow-[0_0_30px_rgb(14_165_233/0.08)] transition focus-within:border-cyan-300/50 focus-within:shadow-[0_0_30px_rgb(14_165_233/0.2)]"
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              rows={1}
              maxLength={8000}
              placeholder="JARVIS에게 메시지 보내기..."
              className="max-h-[200px] flex-1 resize-none bg-transparent px-2 py-2 text-base text-slate-100 placeholder:text-slate-500 outline-none sm:text-[15px]"
            />
            {loading ? (
              <button
                type="button"
                onClick={stop}
                className="h-10 shrink-0 rounded-xl border border-cyan-400/30 px-4 text-sm text-cyan-200 hover:bg-cyan-400/10"
              >
                중지
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                className="h-10 shrink-0 rounded-xl bg-gradient-to-r from-cyan-400 to-sky-500 px-4 text-sm font-semibold text-navy-950 transition hover:brightness-110 disabled:opacity-30"
              >
                전송
              </button>
            )}
          </form>
          <p className="mt-2 text-center text-[11px] text-slate-500">Enter 전송 · Shift+Enter 줄바꿈</p>
        </div>
      </footer>
    </div>
  )
}
