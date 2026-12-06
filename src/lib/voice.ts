import { useCallback, useEffect, useRef, useState } from 'react'

// Minimal typings for the Web Speech API (not in TypeScript's DOM lib everywhere).
type RecognitionEvent = { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }
type Recognition = {
  lang: string
  interimResults: boolean
  continuous: boolean
  maxAlternatives: number
  onresult: ((e: RecognitionEvent) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type RecognitionCtor = new () => Recognition

const OUTPUT_KEY = 'jarvis.voiceOutput'
const MAX_SILENCE = 3 // conversation ends after this many silent listens in a row
const DEDUPE_MS = 4000 // same sentence again within this window is ignored
const WAKE_KEY = 'jarvis.wake'
const WAKE_COOLDOWN_MS = 3000 // a second "자비스" right after the first is ignored
const WAKE_RE = /(자\s?비\s?스|쟈\s?비\s?스|재\s?비\s?스|jarvis)/gi

/** Removes a leading "자비스(야)," from what the user said. */
export const stripWake = (text: string) =>
  text.replace(/^[\s,.!?~]*(자\s?비\s?스|쟈\s?비\s?스|재\s?비\s?스|jarvis)(야|아)?[\s,.!?~]*/i, '').trim()

/** Index just after the last wake word in the text, or -1. */
export function wakeEnd(text: string): number {
  let end = -1
  for (const m of text.matchAll(WAKE_RE)) end = (m.index ?? 0) + m[0].length
  return end
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** True if what the mic heard is (probably) JARVIS's own voice coming from the speaker. */
export function isEcho(heard: string, spoken: string): boolean {
  const h = norm(heard)
  if (h.length < 2) return true // too short to be a real interruption
  if (!spoken) return false
  if (spoken.includes(h)) return true
  let hit = 0
  for (let i = 0; i < h.length - 1; i++) if (spoken.includes(h.slice(i, i + 2))) hit++
  return hit / (h.length - 1) >= 0.6
}

// iOS Safari cuts speech output when the mic opens, so barge-in is disabled there.
const isIOS = () =>
  typeof navigator !== 'undefined' &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))

function getRecognitionCtor(): RecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

const ERROR_MESSAGES: Record<string, string> = {
  'not-allowed': '마이크 권한이 거부되었습니다. 브라우저 주소창의 자물쇠 아이콘에서 마이크를 허용해 주세요.',
  'service-not-allowed': '이 브라우저에서 음성 인식을 사용할 수 없습니다. 마이크 권한과 브라우저 설정을 확인해 주세요.',
  'no-speech': '음성이 들리지 않았습니다. 다시 말씀해 주세요.',
  'audio-capture': '마이크를 찾을 수 없습니다. 마이크 연결을 확인해 주세요.',
  network: '음성 인식 중 네트워크 오류가 발생했습니다.',
  'language-not-supported': '이 브라우저는 한국어 음성 인식을 지원하지 않습니다.',
}

/** Turns markdown-ish AI text into something pleasant to listen to, split into short chunks. */
export function speechChunks(text: string, max = 180): string[] {
  const clean = text
    .replace(/```[\s\S]*?```/g, ' 코드 블록 생략. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' 링크 ')
    .replace(/[*_#>|~]+/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return []
  // Short chunks: some browsers stop long utterances partway.
  const sentences = clean.match(/[^.!?。？！\n]+[.!?。？！]?/g) ?? [clean]
  const chunks: string[] = []
  let cur = ''
  for (const s of sentences) {
    if ((cur + s).length > max && cur) {
      chunks.push(cur.trim())
      cur = ''
    }
    cur += s
    while (cur.length > max) {
      chunks.push(cur.slice(0, max))
      cur = cur.slice(max)
    }
  }
  if (cur.trim()) chunks.push(cur.trim())
  return chunks
}

/**
 * Browser-only voice (free): Korean speech-to-text and text-to-speech.
 * - Only one recognition at a time; normal listening stops any speech (no mic/speaker conflict).
 * - speak() cancels whatever is playing first (no duplicate playback).
 * - Conversation mode: reply is spoken, then the mic reopens; talking over JARVIS interrupts it (barge-in).
 */
export function useVoice(onFinalText: (text: string, meta: { barge: boolean }) => void) {
  const Ctor = typeof window !== 'undefined' ? getRecognitionCtor() : null
  const sttSupported = Boolean(Ctor)
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window
  const [listening, setListening] = useState(false)
  const [speaking, setSpeakingState] = useState(false)
  const [interim, setInterim] = useState('')
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const [outputOn, setOutputOn] = useState(() => ttsSupported && localStorage.getItem(OUTPUT_KEY) === 'on')
  const [convo, setConvo] = useState(false)
  const recRef = useRef<Recognition | null>(null)
  const modeRef = useRef<'normal' | 'barge' | 'wake'>('normal') // what the current recognition is for
  const [wakeOn, setWakeOn] = useState(() => Boolean(Ctor) && localStorage.getItem(WAKE_KEY) === 'on')
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
  const wakeOnRef = useRef(wakeOn)
  wakeOnRef.current = wakeOn
  const wakeConvoRef = useRef(false) // conversation was started by the wake word
  const lastWakeRef = useRef(0)
  const quickEndsRef = useRef(0)
  const onWakeRef = useRef<() => void>(() => {})
  const [standby, setStandby] = useState(false) // a standby recognition is actually running
  const finalRef = useRef(onFinalText)
  const speakIdRef = useRef(0)
  const speakingRef = useRef(false)
  const spokenRef = useRef('') // normalized text being spoken, for the echo filter
  const outputRef = useRef(outputOn)
  const convoRef = useRef(false)
  const silenceRef = useRef(0)
  const lastSentRef = useRef({ text: '', at: 0 })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  finalRef.current = onFinalText
  outputRef.current = outputOn
  const bargeInSupported = !isIOS()

  const setSpeaking = (v: boolean) => {
    speakingRef.current = v
    setSpeakingState(v)
  }
  const clearTimer = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }

  const stopSpeaking = useCallback(() => {
    speakIdRef.current++
    if (ttsSupported) window.speechSynthesis.cancel()
    setSpeaking(false)
  }, [ttsSupported])

  const stopListening = useCallback(() => {
    const rec = recRef.current
    recRef.current = null
    modeRef.current = 'normal'
    setStandby(false)
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null
      rec.abort()
    }
    setListening(false)
    setInterim('')
  }, [])

  /** Ends conversation mode and releases mic + speaker completely. */
  const endConversation = useCallback(
    (notice?: string) => {
      convoRef.current = false
      wakeConvoRef.current = false
      setConvo(false)
      clearTimer()
      stopListening()
      stopSpeaking()
      silenceRef.current = 0
      if (notice) setVoiceError(notice)
    },
    [stopListening, stopSpeaking],
  )

  const listenRef = useRef<(mode?: 'normal' | 'barge' | 'wake') => boolean>(() => false)
  const wakeShouldRun = () =>
    wakeOnRef.current && !convoRef.current && !speakingRef.current && document.visibilityState !== 'hidden'
  const later = (mode: 'normal' | 'barge' | 'wake', ms: number) => {
    clearTimer()
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (mode === 'wake' ? wakeShouldRun() : convoRef.current) listenRef.current(mode)
    }, ms)
  }
  const disableWake = (notice?: string) => {
    wakeOnRef.current = false
    setWakeOn(false)
    localStorage.setItem(WAKE_KEY, 'off')
    if (notice) setVoiceError(notice)
  }

  const listen = useCallback(
    (mode: 'normal' | 'barge' | 'wake' = 'normal'): boolean => {
      if (!Ctor) {
        setVoiceError('이 브라우저는 음성 인식을 지원하지 않습니다. PC·Android는 Chrome 또는 Edge, iPhone은 Safari 최신 버전을 사용해 주세요.')
        return false
      }
      if (recRef.current) {
        if (mode === 'normal' && modeRef.current !== 'normal') stopListening() // watcher/standby -> real listening
        else return true // already listening (single instance)
      }
      clearTimer()
      if (mode === 'normal') {
        setVoiceError(null)
        stopSpeaking() // never listen while JARVIS is talking
      }
      const rec = new Ctor()
      rec.lang = 'ko-KR'
      rec.interimResults = true
      rec.continuous = mode === 'wake' // standby keeps one long session (fewer restarts/beeps)
      rec.maxAlternatives = 1
      let cur = mode
      const heardWhileSpeaking = mode === 'barge' // stays true after a barge-in turns into input
      let finalText = ''
      let fatal = false
      let base = 0 // where the user's words start (after the wake word)
      let skipSilence = false
      const startedAt = Date.now()
      rec.onresult = (e) => {
        let fin = ''
        let temp = ''
        for (let i = 0; i < e.results.length; i++) {
          const r = e.results[i]
          if (r.isFinal) fin += r[0].transcript
          else temp += r[0].transcript
        }
        finalText = fin
        const heard = (fin + temp).trim()
        if (cur === 'wake') {
          const end = wakeEnd(fin + temp)
          if (end < 0) return
          const now = Date.now()
          if (now - lastWakeRef.current < WAKE_COOLDOWN_MS) return // duplicate call
          lastWakeRef.current = now
          // Wake word heard: this same recognition becomes the first voice input of a conversation.
          cur = 'normal'
          modeRef.current = 'normal'
          base = Math.min(end, fin.length)
          if (end > fin.length) base = fin.length // wake word still in the interim part
          setStandby(false)
          wakeConvoRef.current = true
          convoRef.current = true
          setConvo(true)
          silenceRef.current = 0
          setVoiceError(null)
          setListening(true)
          onWakeRef.current()
        }
        if (cur === 'barge') {
          if (isEcho(heard, spokenRef.current)) return // JARVIS hearing itself
          cur = 'normal' // the user is talking: interrupt playback and take the input
          modeRef.current = 'normal'
          stopSpeaking()
          setListening(true)
        }
        const said = stripWake(fin.slice(base) + temp)
        setInterim(said)
        // A continuous (ex-standby) session doesn't stop on its own: end it at the first final result.
        if (rec.continuous && e.results[e.results.length - 1].isFinal) {
          if (!stripWake(fin.slice(base))) skipSilence = true // only "자비스": listen again for the request
          rec.stop()
        }
      }
      rec.onerror = (e) => {
        if (e.error === 'aborted') return
        if (e.error === 'no-speech' && (convoRef.current || cur !== 'normal')) return // handled in onend
        fatal = e.error !== 'no-speech'
        if (cur === 'wake' && fatal) disableWake(`호출 대기가 꺼졌습니다. ${ERROR_MESSAGES[e.error] ?? `음성 인식 오류 (${e.error})`}`)
        else if (cur !== 'barge' || fatal) setVoiceError(ERROR_MESSAGES[e.error] ?? `음성 인식 오류가 발생했습니다 (${e.error}).`)
      }
      rec.onend = () => {
        if (recRef.current !== rec) return
        recRef.current = null
        modeRef.current = 'normal'
        setStandby(false)
        setListening(false)
        setInterim('')
        if (fatal) {
          if (wakeOnRef.current) disableWake()
          if (convoRef.current) endConversation()
          return
        }
        if (cur === 'wake') {
          // Standby ended (browser time limit / silence): restart, unless it keeps failing instantly.
          quickEndsRef.current = Date.now() - startedAt < 1000 ? quickEndsRef.current + 1 : 0
          if (quickEndsRef.current >= 5) return disableWake('이 브라우저에서는 호출 대기를 계속 유지할 수 없어 꺼졌습니다. 🎤 버튼으로 음성 대화를 시작해 주세요.')
          if (wakeShouldRun()) later('wake', 300)
          return
        }
        if (cur === 'barge') {
          // Watcher ended without a real interruption: keep watching while JARVIS still talks.
          if (convoRef.current && speakingRef.current) later('barge', 250)
          return
        }
        const text = stripWake(finalText.slice(base))
        if (text) {
          const last = lastSentRef.current
          if (norm(last.text) === norm(text) && Date.now() - last.at < DEDUPE_MS) {
            if (convoRef.current) later('normal', 300) // duplicate recognition: ignore, keep listening
            return
          }
          lastSentRef.current = { text, at: Date.now() }
          silenceRef.current = 0
          finalRef.current(text, { barge: heardWhileSpeaking })
          return
        }
        if (convoRef.current) {
          if (skipSilence) return void later('normal', 200)
          // Started by "자비스": one quiet turn returns to standby. Started by the button: three.
          if (++silenceRef.current >= (wakeConvoRef.current ? 1 : MAX_SILENCE))
            endConversation(wakeConvoRef.current ? undefined : '한동안 말씀이 없어 음성 대화를 종료했습니다.')
          else later('normal', 300)
        }
      }
      recRef.current = rec
      modeRef.current = mode
      try {
        rec.start()
        if (mode === 'normal') setListening(true)
        if (mode === 'wake') setStandby(true)
        return true
      } catch {
        recRef.current = null
        modeRef.current = 'normal'
        if (mode === 'barge') return false // fall back to listening after speech ends
        if (mode === 'wake') {
          disableWake('호출 대기를 시작할 수 없습니다. 마이크 권한을 확인해 주세요.')
          return false
        }
        if (convoRef.current) endConversation()
        setVoiceError('음성 인식을 시작할 수 없습니다. 잠시 후 다시 시도해 주세요.')
        return false
      }
    },
    [Ctor, stopSpeaking, stopListening, endConversation],
  )
  listenRef.current = listen
  const startListening = useCallback(() => void listen('normal'), [listen])

  /** Speaks the text in Korean after cancelling any current speech. Returns false if nothing is spoken. */
  const speak = useCallback(
    (text: string, opts: { force?: boolean; onDone?: () => void } = {}) => {
      if (!ttsSupported || !(outputRef.current || opts.force)) return false
      const chunks = speechChunks(text)
      if (!chunks.length) return false
      const synth = window.speechSynthesis
      if (modeRef.current === 'wake') stopListening() // standby never hears JARVIS's own voice
      const id = ++speakIdRef.current // bump first: events of the cancelled speech are then ignored
      synth.cancel()
      spokenRef.current = norm(chunks.join(' '))
      const voice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith('ko'))
      const done = () => {
        if (id !== speakIdRef.current) return
        setSpeaking(false)
        opts.onDone?.()
      }
      chunks.forEach((chunk, i) => {
        const u = new SpeechSynthesisUtterance(chunk)
        u.lang = 'ko-KR'
        if (voice) u.voice = voice
        u.rate = 1.05
        if (i === 0)
          u.onstart = () => {
            if (id !== speakIdRef.current) return
            setSpeaking(true)
            if (modeRef.current === 'wake') stopListening() // standby never hears JARVIS's own voice
            // Barge-in: open the mic shortly after JARVIS starts talking.
            if (convoRef.current && bargeInSupported) later('barge', 400)
          }
        if (i === chunks.length - 1) u.onend = done
        u.onerror = done
        synth.speak(u)
      })
      return true
    },
    [ttsSupported, bargeInSupported, stopListening],
  )

  /** Call with each finished AI answer. In conversation mode it is always spoken, then the mic reopens. */
  const onReply = useCallback(
    (text: string) => {
      if (!convoRef.current) return void speak(text)
      const spoken = speak(text, { force: true, onDone: () => convoRef.current && listenRef.current('normal') })
      if (!spoken) listen('normal')
    },
    [speak, listen],
  )

  /** Call when an answer failed: in conversation mode, listen again. */
  const replyFailed = useCallback(() => {
    if (convoRef.current) later('normal', 600)
  }, [])

  /** Stops JARVIS talking; in conversation mode the mic opens right away. */
  const interrupt = useCallback(() => {
    stopSpeaking()
    if (convoRef.current) listen('normal')
  }, [stopSpeaking, listen])

  const startConversation = useCallback(() => {
    if (!Ctor) return void listen('normal') // shows the unsupported message
    convoRef.current = true
    wakeConvoRef.current = false
    setConvo(true)
    silenceRef.current = 0
    // iOS Safari only allows speech that starts from a tap: "unlock" it now with a silent utterance.
    if (ttsSupported) window.speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(' '), { volume: 0 }))
    listen('normal')
  }, [Ctor, ttsSupported, listen])

  const toggleOutput = useCallback(() => {
    if (!ttsSupported) {
      setVoiceError('이 브라우저는 음성 출력을 지원하지 않습니다.')
      return
    }
    setOutputOn((on) => {
      const next = !on
      localStorage.setItem(OUTPUT_KEY, next ? 'on' : 'off')
      if (!next && !convoRef.current) stopSpeaking()
      // iOS Safari only allows speech that starts from a tap: "unlock" it now with a silent utterance.
      else if (next) window.speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(' '), { volume: 0 }))
      return next
    })
  }, [ttsSupported, stopSpeaking])

  /** Wake-word standby on/off (the tap also grants mic permission). */
  const toggleWake = useCallback(() => {
    if (!Ctor) {
      setVoiceError('이 브라우저는 음성 인식을 지원하지 않아 호출어를 쓸 수 없습니다. PC·Android는 Chrome 또는 Edge를 사용해 주세요.')
      return
    }
    if (wakeOnRef.current) {
      disableWake()
      if (modeRef.current === 'wake') stopListening()
      return
    }
    wakeOnRef.current = true
    setWakeOn(true)
    localStorage.setItem(WAKE_KEY, 'on')
    quickEndsRef.current = 0
    setVoiceError(null)
    if (ttsSupported) window.speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(' '), { volume: 0 }))
    if (wakeShouldRun()) listen('wake')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Ctor, ttsSupported, listen, stopListening])

  // Standby runs whenever it is on and nothing else uses the mic/speaker (also after each answer).
  useEffect(() => {
    if (!wakeOn || convo || speaking || !visible) return
    const id = setTimeout(() => {
      if (!recRef.current && wakeShouldRun()) listenRef.current('wake')
    }, 400)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wakeOn, convo, speaking, visible])

  /** Stops everything (mic, speech and conversation mode). */
  const stopAll = useCallback(() => endConversation(), [endConversation])

  useEffect(() => {
    if (ttsSupported) window.speechSynthesis.getVoices() // warm up voice list
    // Leaving the tab (e.g. phone screen off) ends the conversation so the mic is released.
    const onHide = () => {
      const hidden = document.visibilityState === 'hidden'
      setVisible(!hidden)
      if (!hidden) return
      if (convoRef.current) endConversation()
      if (modeRef.current === 'wake') stopListening() // browsers stop the mic in background tabs anyway
    }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      convoRef.current = false
      clearTimer()
      const rec = recRef.current
      if (rec) {
        rec.onresult = rec.onerror = rec.onend = null
        rec.abort()
      }
      if (ttsSupported) window.speechSynthesis.cancel()
    }
  }, [ttsSupported, endConversation, stopListening])

  return {
    sttSupported,
    ttsSupported,
    bargeInSupported,
    listening,
    speaking,
    interim,
    voiceError,
    clearVoiceError: () => setVoiceError(null),
    outputOn,
    convo,
    wakeOn,
    standby,
    toggleWake,
    setOnWake: (fn: () => void) => void (onWakeRef.current = fn),
    startConversation,
    endConversation: () => endConversation(),
    onReply,
    replyFailed,
    interrupt,
    startListening,
    stopListening,
    speak,
    stopSpeaking,
    stopAll,
    toggleOutput,
  }
}
