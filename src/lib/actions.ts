import { authHeaders } from './chat'

export type ActionStep = {
  tool: string
  label: string
  risk: 'read' | 'write' | 'dangerous'
  description: string
  note?: string
  result?: { status: 'pending' | 'succeeded' | 'failed' | 'skipped'; summary?: string; verified?: boolean }
}
export type ActionRun = {
  id: string
  command: string
  goal: string
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'rejected'
  needs_approval: boolean
  steps: ActionStep[]
  report: string
  created_at: string
}

export const RUN_STATUS_KO: Record<ActionRun['status'], string> = {
  pending: '승인 대기',
  running: '실행 중',
  succeeded: '완료',
  failed: '실패',
  cancelled: '취소됨',
  expired: '만료됨',
  rejected: '실행 불가',
}

/**
 * Cheap local check so only task-like commands go to the planner (saves free AI quota).
 * Anything the planner decides is not a task falls back to normal chat.
 */
export function looksLikeAction(text: string): boolean {
  const t = text.replace(/\s+/g, '')
  if (/어떻게|방법|왜|추천|조언/.test(t)) return false
  const subject = /(작업|할일|태스크|task|todo|프로젝트)/i.test(t)
  const verb = /(등록|추가|넣어|만들어|완료|끝났|끝냈|마쳤|시작|진행중|보류|바꿔|변경|상태|목록|보여|알려|조회|리스트|확인|뭐있|뭐야|남았|처리)/.test(t)
  // Status changes are often said without "작업": "레벨 디자인 완료로 바꿔줘", "상태를 보류로 변경해줘".
  const statusChange =
    /(완료|진행중|진행|보류|할일|대기|시작|todo|done)(으로|로|처리|상태)/i.test(t) ||
    /상태(를|좀)?(바꿔|변경|수정)/.test(t) ||
    /(끝났|끝냈|마쳤|다했|완료했)(어|다|음|습니다|요)/.test(t)
  return (subject && verb) || statusChange
}

export class ActionError extends Error {
  status: number
  run?: ActionRun
  constructor(message: string, status: number, run?: ActionRun) {
    super(message)
    this.status = status
    this.run = run
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...authHeaders() } })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ActionError(data?.error ?? `요청 실패 (${res.status})`, res.status, data?.run)
  return data as T
}

export const actionsApi = {
  plan: (command: string, project: string, signal?: AbortSignal) =>
    api<{ kind: 'none' } | { kind: 'run'; run: ActionRun; persistent: boolean }>('/actions/plan', { method: 'POST', body: JSON.stringify({ command, project }), signal }),
  approve: (id: string) => api<{ run: ActionRun }>(`/actions/${id}/approve`, { method: 'POST' }),
  cancel: (id: string) => api<{ run: ActionRun }>(`/actions/${id}/cancel`, { method: 'POST' }),
  list: () => api<{ runs: ActionRun[]; persistent: boolean }>('/actions'),
}

/** Text form of a run for the chat history and for speaking. */
export function runText(run: ActionRun): string {
  if (run.status === 'pending') return [run.report, ...run.steps.map((s) => `· ${s.description}${s.note ? ` (${s.note})` : ''}`)].join('\n')
  return run.report || RUN_STATUS_KO[run.status]
}
