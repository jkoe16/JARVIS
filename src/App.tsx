import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ChatError, setToken, streamChat, type Message } from './lib/chat'
import MemoryPanel from './MemoryPanel'
import ConnectorsPanel from './ConnectorsPanel'
import { restoreConnections, savedScopes } from './lib/connectors'
import { useVoice } from './lib/voice'
import HoloAvatar from './HoloAvatar'
import ActionCard from './ActionCard'
import { ActionError, actionsApi, looksLikeAction, matchApproval, runText, spokenSummary, type ActionRun } from './lib/actions'
import { askNotificationPermission, koreanWhen, notify, useReminders } from './lib/reminders'

type ChatItem = Message & { action?: ActionRun }

const PROJECT_KEY = 'jarvis.project'
const AVATAR_KEY = 'jarvis.avatar'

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

const PHASE_LABEL: Record<string, string> = { listening: '듣는 중', thinking: '생각하는 중', speaking: '말하는 중' }
const HUD_STYLE: Record<string, string> = {
  listening: 'border-rose-400/30 bg-rose-500/10 text-rose-100',
  thinking: 'border-amber-400/30 bg-amber-500/10 text-amber-100',
  speaking: 'border-cyan-400/30 bg-cyan-500/10 text-cyan-100',
  idle: 'border-cyan-400/15 bg-navy-900/60 text-slate-300',
}

/** Listening: pulsing ring · thinking: bouncing dots · speaking: equalizer bars. */
function PhaseIcon({ phase }: { phase: string }) {
  if (phase === 'listening')
    return (
      <span className="relative flex h-3 w-3 shrink-0" aria-hidden>
        <span className="absolute inset-0 animate-ping rounded-full bg-rose-400/70" />
        <span className="relative h-3 w-3 rounded-full bg-rose-400" />
      </span>
    )
  if (phase === 'thinking')
    return (
      <span className="inline-flex shrink-0 gap-1" aria-hidden>
        {['-0.3s', '-0.15s', '0s'].map((d) => (
          <span key={d} className="h-1.5 w-1.5 animate-bounce rounded-full bg-amber-300" style={{ animationDelay: d }} />
        ))}
      </span>
    )
  if (phase === 'speaking')
    return (
      <span className="inline-flex h-4 shrink-0 items-end gap-0.5" aria-hidden>
        {[0, 0.2, 0.4, 0.1].map((d) => (
          <span key={d} className="w-1 animate-eq rounded-sm bg-cyan-300" style={{ animationDelay: `${d}s` }} />
        ))}
      </span>
    )
  return <span className="h-2 w-2 shrink-0 rounded-full bg-slate-500" aria-hidden />
}

export default function App() {
  const [messages, setMessages] = useState<ChatItem[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needToken, setNeedToken] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [conversationId, setConversationId] = useState<string>(() => crypto.randomUUID())
  const [project, setProject] = useState(() => localStorage.getItem(PROJECT_KEY) ?? '')
  const [panelOpen, setPanelOpen] = useState(false)
  const [appsOpen, setAppsOpen] = useState(false)
  const [avatarOn, setAvatarOn] = useState(() => localStorage.getItem(AVATAR_KEY) !== 'off')
  const abortRef = useRef<AbortController | null>(null)
  // Voice: a finished utterance is sent like a typed message (latest send via ref).
  const sendRef = useRef<(text: string, voiceMeta?: { barge: boolean }) => void>(() => {})
  const voice = useVoice((text, meta) => sendRef.current(text, meta))
  // Latest task waiting for approval (voice approval applies only to this one).
  const pendingRef = useRef<{ id: string; at: number; dangerous: boolean } | null>(null)
  voice.setOnWake(() => setAvatarOn(true)) // "자비스" brings the hologram up (not saved as a setting)
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Reminders: fire the due ones while this page is open (notification + chat line + voice, even if voice output is off).
  const reminders = useReminders((r, late) => {
    const line = late ? `놓친 알림 (${koreanWhen(r.due_at)}): ${r.text}` : `알림: ${r.text}`
    notify('JARVIS 알림', line, r.id)
    setMessages((prev) => [...prev, { role: 'assistant', content: line }])
    voice.speak(late ? `놓친 알림이 있어요. ${r.text}` : `알림이에요. ${r.text}`, { force: true })
  })

  // Reconnect apps the user connected before (the server forgets connections when it restarts; the login may still be valid).
  useEffect(() => {
    void restoreConnections()
  }, [])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, loading])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  async function send(text: string, voiceMeta?: { barge: boolean }) {
    const content = text.trim()
    if (!content || loading) return
    const pend = pendingRef.current
    const answer = voiceMeta && pend ? matchApproval(content) : null
    if (answer && pend) return voiceDecision(content, answer, pend, voiceMeta!.barge)
    voice.stopSpeaking() // a new question interrupts the previous spoken answer
    voice.stopListening() // no second voice input while this one is being answered
    let full = ''
    const history: ChatItem[] = [...messages, { role: 'user', content }]
    setMessages([...history, { role: 'assistant', content: '' }])
    setInput('')
    setError(null)
    setLoading(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      // Task commands go to the execution engine first; anything that isn't a task falls through to chat.
      if (looksLikeAction(content)) {
        let run: ActionRun | null
        try {
          if (Object.keys(savedScopes()).length) await restoreConnections() // the server may have restarted (Render free sleeps)
          const recent = messages.slice(-3).map((m) => `${m.role === 'user' ? '사용자' : 'JARVIS'}: ${m.content.slice(0, 300)}`)
          const out = await actionsApi.plan(content, project, ctrl.signal, recent)
          run = out.kind === 'run' ? out.run : null // planner says it's not a task: answer as chat
        } catch (e) {
          if (ctrl.signal.aborted) throw e
          // Engine error: show it instead of silently answering as chat.
          const msg = `작업 실행 엔진 오류: ${e instanceof Error ? e.message : '알 수 없는 오류'}`
          setMessages((prev) => [...prev.slice(0, -1), { role: 'assistant', content: msg }])
          setError(msg)
          voice.replyFailed()
          return
        }
        if (run) {
          const text = runText(run)
          setMessages((prev) => [...prev.slice(0, -1), { role: 'assistant', content: text, action: run }])
          if (run.status === 'pending') pendingRef.current = { id: run.id, at: Date.now(), dangerous: run.steps.some((s) => s.risk === 'dangerous') }
          voice.onReply(spokenSummary(run))
          return
        }
      }
      const notice = await streamChat(
        history.map(({ role, content }) => ({ role, content })),
        (chunk) => {
          full += chunk
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            next[next.length - 1] = { ...last, content: last.content + chunk }
            return next
          })
        },
        ctrl.signal,
        { conversationId, project },
      )
      if (notice) setError(notice)
      // Speak only after the whole answer has arrived; in voice conversation the mic reopens afterwards.
      voice.onReply(full)
    } catch (e) {
      if (ctrl.signal.aborted) return
      voice.replyFailed()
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

  sendRef.current = send

  /** Approve or cancel a planned task run (the server runs it at most once). */
  async function decide(id: string, kind: 'approve' | 'cancel', via: 'button' | 'voice' = 'button') {
    // Ask for notification permission while still inside the click (browsers ignore it later), once.
    const planned = messages.find((m) => m.action?.id === id)?.action
    if (kind === 'approve' && planned?.steps.some((s) => s.tool === 'add_reminder')) askNotificationPermission()
    let run: ActionRun | undefined
    try {
      run = (kind === 'approve' ? await actionsApi.approve(id, via) : await actionsApi.cancel(id)).run
      if (pendingRef.current?.id === id) pendingRef.current = null
    } catch (e) {
      run = e instanceof ActionError ? e.run : undefined
      const msg = e instanceof Error ? e.message : '작업 처리 중 오류가 발생했습니다.'
      setError(msg)
      if (via === 'voice' && (!run || run.status === 'pending')) voice.onReply(msg) // keep the voice conversation going
    }
    if (!run) return
    const done = run
    setMessages((prev) => prev.map((m) => (m.action?.id === id ? { ...m, content: runText(done), action: done } : m)))
    if (done.steps.some((s) => s.tool === 'add_reminder' || s.tool === 'cancel_reminder')) {
      void reminders.refresh()
    }
    if (done.status === 'pending') return // refused (e.g. voice approval too late): card stays for the button
    voice.onReply(kind === 'cancel' ? '취소했어요. 아무것도 바뀌지 않았어요.' : spokenSummary(done))
  }

  /** "실행"/"취소" said while a task waits for approval. */
  async function voiceDecision(said: string, answer: 'approve' | 'cancel', pend: { id: string; at: number; dangerous: boolean }, barge: boolean) {
    const reply = (text: string) => {
      setMessages((prev) => [...prev, { role: 'user', content: said }, { role: 'assistant', content: text }])
      voice.onReply(text)
    }
    // Anything heard while JARVIS was talking could be its own voice: never an approval.
    if (barge) return reply('제가 말하는 중에 들린 소리는 승인으로 받지 않아요. 다시 말씀해 주세요.')
    if (answer === 'approve' && pend.dangerous) return reply('위험한 작업은 화면의 실행 버튼으로만 승인할 수 있어요.')
    if (answer === 'approve' && Date.now() - pend.at > 60_000) {
      pendingRef.current = null
      return reply('음성 승인 시간(1분)이 지났어요. 화면의 실행 버튼을 눌러 주세요.')
    }
    setMessages((prev) => [...prev, { role: 'user', content: said }])
    await decide(pend.id, answer, 'voice')
  }

  function stop() {
    abortRef.current?.abort()
    voice.stopAll()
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
    voice.stopAll()
    setMessages([])
    setError(null)
    setConversationId(crypto.randomUUID())
  }

  function toggleAvatar() {
    setAvatarOn((on) => {
      localStorage.setItem(AVATAR_KEY, on ? 'off' : 'on')
      return !on
    })
  }

  function changeProject(p: string) {
    setProject(p)
    localStorage.setItem(PROJECT_KEY, p)
  }

  const empty = messages.length === 0
  const phase = voice.listening ? 'listening' : loading ? 'thinking' : voice.speaking ? 'speaking' : 'idle'

  return (
    <div className="relative flex h-dvh flex-col">
      <div className="grid-overlay pointer-events-none fixed inset-0" />
      {avatarOn && !empty && (
        <div className="pointer-events-none fixed inset-0 z-0 grid place-items-center opacity-20" aria-hidden>
          <HoloAvatar active={loading || voice.speaking || voice.listening} className="h-[70vmin] w-[70vmin]" />
        </div>
      )}
      <ConnectorsPanel open={appsOpen} onClose={() => setAppsOpen(false)} />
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

      <header className="relative z-10 flex items-center justify-between gap-2 border-b border-cyan-400/10 bg-navy-950/60 px-3 py-3 backdrop-blur-md sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <Orb size="sm" active={loading || voice.speaking} />
          <div>
            <h1 className="bg-gradient-to-r from-cyan-300 to-sky-400 bg-clip-text text-base font-semibold tracking-[0.2em] text-transparent sm:text-lg sm:tracking-[0.3em]">
              JARVIS
            </h1>
            <p className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <span
                className={`h-1.5 w-1.5 rounded-full ${phase === 'listening' ? 'animate-pulse bg-rose-400' : phase === 'speaking' ? 'animate-pulse bg-cyan-300' : phase === 'thinking' ? 'animate-pulse bg-amber-300' : 'bg-teal-400'}`}
              />
              <span aria-live="polite">{PHASE_LABEL[phase] ?? (voice.convo ? '음성 대화 중' : voice.standby ? '“자비스” 대기 중' : '온라인')}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 sm:gap-2">
          {project && <span className="hidden max-w-[10rem] truncate rounded-md bg-sky-500/15 px-2 py-1 text-[11px] text-sky-200 sm:inline">{project}</span>}
          {voice.speaking && (
            <button
              onClick={voice.interrupt}
              className="whitespace-nowrap rounded-lg border border-cyan-300/40 bg-cyan-400/10 px-2.5 py-1.5 text-xs text-cyan-100 transition hover:bg-cyan-400/20"
              aria-label="음성 중지"
            >
              ■<span className="hidden sm:inline"> 음성</span> 중지
            </button>
          )}
          <button
            onClick={voice.toggleOutput}
            aria-pressed={voice.outputOn}
            aria-label={voice.outputOn ? '음성 출력 끄기' : '음성 출력 켜기'}
            title={voice.outputOn ? '음성 출력 끄기' : '음성 출력 켜기'}
            className={`rounded-lg border px-2.5 py-1.5 transition ${voice.outputOn ? 'border-cyan-300/50 bg-cyan-400/15 text-cyan-100' : 'border-cyan-400/20 text-slate-400 hover:text-cyan-200'}`}
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M11 5 6 9H2v6h4l5 4V5z" />
              {voice.outputOn ? <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /> : <path d="m22 9-6 6M16 9l6 6" />}
            </svg>
          </button>
          <button
            onClick={toggleAvatar}
            aria-pressed={avatarOn}
            aria-label={avatarOn ? '아바타 숨기기' : '아바타 표시'}
            title={avatarOn ? '아바타 숨기기' : '아바타 표시'}
            className={`rounded-lg border px-2.5 py-1.5 transition ${avatarOn ? 'border-cyan-300/50 bg-cyan-400/15 text-cyan-100' : 'border-cyan-400/20 text-slate-400 hover:text-cyan-200'}`}
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 3c-4 0-6.5 3-6.5 7 0 3.5 2.5 8 6.5 8s6.5-4.5 6.5-8c0-4-2.5-7-6.5-7z" />
              <path d="M9 10h.01M15 10h.01M9.5 14h5" />
              {!avatarOn && <path d="m3 3 18 18" />}
            </svg>
          </button>
          <button
            onClick={() => setAppsOpen(true)}
            className="whitespace-nowrap rounded-lg border border-cyan-400/20 px-2.5 py-1.5 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10 sm:px-3"
          >
            앱
          </button>
          <button
            onClick={() => setPanelOpen(true)}
            className="whitespace-nowrap rounded-lg border border-cyan-400/20 px-2.5 py-1.5 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10 sm:px-3"
          >
            기억
          </button>
          {!empty && (
            <button
              onClick={reset}
              className="whitespace-nowrap rounded-lg border border-cyan-400/20 px-2.5 py-1.5 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10 sm:px-3"
            >
              새 대화
            </button>
          )}
        </div>
      </header>

      <main className="relative z-10 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6 sm:px-6">
          {empty ? (
            <div className={`flex flex-col items-center text-center ${avatarOn ? 'pt-[2vh]' : 'pt-[8vh]'}`}>
              {avatarOn ? (
                <HoloAvatar active={loading || voice.speaking || voice.listening} className="h-60 w-60 sm:h-72 sm:w-72 lg:h-80 lg:w-80" />
              ) : (
                <Orb />
              )}
              <h2 className={`${avatarOn ? 'mt-2' : 'mt-8'} text-2xl font-light text-slate-100 sm:text-3xl`}>무엇을 도와드릴까요?</h2>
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
                    {m.action ? (
                      <ActionCard run={m.action} onApprove={() => decide(m.action!.id, 'approve')} onCancel={() => decide(m.action!.id, 'cancel')} />
                    ) : m.content || (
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
          {voice.voiceError && (
            <div role="alert" className="mb-2 flex items-start justify-between gap-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-100">
              <span>{voice.voiceError}</span>
              <button onClick={voice.clearVoiceError} className="text-amber-200 hover:text-white" aria-label="닫기">
                ✕
              </button>
            </div>
          )}
          {(voice.convo || voice.listening) && (
            <div
              data-phase={phase}
              className={`mb-2 flex items-center gap-3 rounded-lg border px-3 py-2 text-sm ${HUD_STYLE[phase]}`}
              aria-live="polite"
            >
              <PhaseIcon phase={phase} />
              <span className="min-w-0 flex-1 truncate">
                {phase === 'listening'
                  ? voice.interim || '듣고 있어요… 말씀하세요'
                  : phase === 'thinking'
                    ? '생각하는 중…'
                    : phase === 'speaking'
                      ? voice.bargeInSupported
                        ? '말하는 중… 말씀하시면 멈춰요'
                        : '말하는 중… ■ 중지로 끊기'
                      : '잠시만요…'}
              </span>
              {voice.convo && (
                <button onClick={voice.endConversation} className="shrink-0 whitespace-nowrap rounded-md border border-current/30 px-2 py-0.5 text-xs hover:bg-white/10">
                  대화 종료
                </button>
              )}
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
            <button
              type="button"
              onClick={voice.convo ? voice.endConversation : voice.startConversation}
              disabled={loading && !voice.convo}
              aria-pressed={voice.convo}
              aria-label={voice.convo ? '음성 대화 종료' : '음성 대화 시작'}
              title={voice.sttSupported ? (voice.convo ? '음성 대화 종료' : '음성 대화 시작') : '이 브라우저는 음성 인식을 지원하지 않습니다'}
              className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl border transition disabled:opacity-30 ${
                voice.convo
                  ? 'animate-pulse border-rose-400/60 bg-rose-500/20 text-rose-100'
                  : voice.sttSupported
                    ? 'border-cyan-400/25 text-cyan-200 hover:bg-cyan-400/10'
                    : 'border-slate-600/40 text-slate-500'
              }`}
            >
              {voice.convo ? (
                <span className="h-3 w-3 rounded-sm bg-rose-200" aria-hidden />
              ) : (
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                </svg>
              )}
            </button>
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
          <div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
            <span className="hidden sm:inline">Enter 전송 · Shift+Enter 줄바꿈 · 🎤 음성 대화</span>
            <button
              type="button"
              onClick={voice.toggleWake}
              aria-pressed={voice.wakeOn}
              aria-label={voice.wakeOn ? '호출 대기 끄기' : '호출 대기 켜기'}
              title="이 탭이 열려 있고 화면이 켜져 있을 때만 대기합니다"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition ${voice.wakeOn ? 'border-cyan-300/50 bg-cyan-400/10 text-cyan-100' : 'border-slate-600/50 hover:text-cyan-200'}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${voice.standby ? 'animate-pulse bg-cyan-300' : voice.wakeOn ? 'bg-cyan-300/60' : 'bg-slate-500'}`} />
              “자비스” 호출 {voice.wakeOn ? '켜짐' : '꺼짐'}
            </button>
            {voice.wakeOn && <span>탭이 열려 있고 화면이 켜져 있을 때만 들어요</span>}
          </div>
        </div>
      </footer>
    </div>
  )
}
