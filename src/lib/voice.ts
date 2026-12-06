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
 * - Only one recognition at a time; starting the mic stops any speech (no mic/speaker conflict).
 * - speak() cancels whatever is playing first (no duplicate playback).
 */
export function useVoice(onFinalText: (text: string) => void) {
  const Ctor = typeof window !== 'undefined' ? getRecognitionCtor() : null
  const sttSupported = Boolean(Ctor)
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [interim, setInterim] = useState('')
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const [outputOn, setOutputOn] = useState(() => ttsSupported && localStorage.getItem(OUTPUT_KEY) === 'on')
  const recRef = useRef<Recognition | null>(null)
  const finalRef = useRef(onFinalText)
  const speakIdRef = useRef(0)
  const outputRef = useRef(outputOn)
  finalRef.current = onFinalText
  outputRef.current = outputOn

  const stopSpeaking = useCallback(() => {
    speakIdRef.current++
    if (ttsSupported) window.speechSynthesis.cancel()
    setSpeaking(false)
  }, [ttsSupported])

  const stopListening = useCallback(() => {
    const rec = recRef.current
    recRef.current = null
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null
      rec.abort()
    }
    setListening(false)
    setInterim('')
  }, [])

  const startListening = useCallback(() => {
    setVoiceError(null)
    if (!Ctor) {
      setVoiceError('이 브라우저는 음성 인식을 지원하지 않습니다. PC·Android는 Chrome 또는 Edge, iPhone은 Safari 최신 버전을 사용해 주세요.')
      return
    }
    if (recRef.current) return // already listening
    stopSpeaking() // never listen while JARVIS is talking
    const rec = new Ctor()
    rec.lang = 'ko-KR'
    rec.interimResults = true
    rec.continuous = false
    rec.maxAlternatives = 1
    let finalText = ''
    rec.onresult = (e) => {
      let temp = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) finalText += r[0].transcript
        else temp += r[0].transcript
      }
      setInterim((finalText + temp).trim())
    }
    rec.onerror = (e) => {
      if (e.error === 'aborted') return
      setVoiceError(ERROR_MESSAGES[e.error] ?? `음성 인식 오류가 발생했습니다 (${e.error}).`)
    }
    rec.onend = () => {
      recRef.current = null
      setListening(false)
      setInterim('')
      const text = finalText.trim()
      if (text) finalRef.current(text)
    }
    recRef.current = rec
    try {
      rec.start()
      setListening(true)
    } catch {
      recRef.current = null
      setVoiceError('음성 인식을 시작할 수 없습니다. 잠시 후 다시 시도해 주세요.')
    }
  }, [Ctor, stopSpeaking])

  /** Speaks the text in Korean after cancelling any current speech. */
  const speak = useCallback(
    (text: string) => {
      if (!ttsSupported || !outputRef.current) return
      const chunks = speechChunks(text)
      if (!chunks.length) return
      const synth = window.speechSynthesis
      synth.cancel()
      const id = ++speakIdRef.current
      const voice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith('ko'))
      chunks.forEach((chunk, i) => {
        const u = new SpeechSynthesisUtterance(chunk)
        u.lang = 'ko-KR'
        if (voice) u.voice = voice
        u.rate = 1.05
        if (i === 0) u.onstart = () => id === speakIdRef.current && setSpeaking(true)
        if (i === chunks.length - 1) u.onend = () => id === speakIdRef.current && setSpeaking(false)
        u.onerror = () => id === speakIdRef.current && setSpeaking(false)
        synth.speak(u)
      })
    },
    [ttsSupported],
  )

  const toggleOutput = useCallback(() => {
    if (!ttsSupported) {
      setVoiceError('이 브라우저는 음성 출력을 지원하지 않습니다.')
      return
    }
    setOutputOn((on) => {
      const next = !on
      localStorage.setItem(OUTPUT_KEY, next ? 'on' : 'off')
      if (!next) stopSpeaking()
      // iOS Safari only allows speech that starts from a tap: "unlock" it now with a silent utterance.
      else window.speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(' '), { volume: 0 }))
      return next
    })
  }, [ttsSupported, stopSpeaking])

  /** Stops everything (mic and speech). */
  const stopAll = useCallback(() => {
    stopListening()
    stopSpeaking()
  }, [stopListening, stopSpeaking])

  useEffect(() => {
    if (ttsSupported) window.speechSynthesis.getVoices() // warm up voice list
    return () => {
      recRef.current?.abort()
      if (ttsSupported) window.speechSynthesis.cancel()
    }
  }, [ttsSupported])

  return {
    sttSupported,
    ttsSupported,
    listening,
    speaking,
    interim,
    voiceError,
    clearVoiceError: () => setVoiceError(null),
    outputOn,
    startListening,
    stopListening,
    speak,
    stopSpeaking,
    stopAll,
    toggleOutput,
  }
}
