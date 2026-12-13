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
/** App names that send a command to the task engine (with a verb). Extend when a connector is added. */
const APP_WORDS = /(구글드라이브|드라이브|drive|구글문서|구글독스|docs|문서|시트|sheets|슬라이드|slides|발표자료|연락처|주소록|전화번호|구글태스크|구글할일|유튜브|youtube|카톡|카카오톡)/i

export function looksLikeAction(text: string): boolean {
  const t = text.replace(/\s+/g, '')
  // "내일 날씨 어떻게 돼?" asks for the forecast, not advice.
  if (/(날씨|기온|예보).*어떻게(돼|될|되)/.test(t)) return true
  // An explicit web search (Tavily), even for advice: "김치 담그는 방법 검색해줘", "인터넷에서 환율 찾아줘".
  if (/검색(해줘|해주|해봐|좀)/.test(t) || /(인터넷|웹)에서.*(찾아|검색|알아봐)/.test(t)) return true
  if (/어떻게|방법|왜|추천|조언/.test(t)) return false
  const subject = /(작업|할일|태스크|task|todo|프로젝트)/i.test(t)
  const verb = /(등록|추가|넣어|만들어|완료|끝났|끝냈|마쳤|시작|진행중|보류|바꿔|변경|상태|목록|보여|알려|조회|리스트|확인|뭐있|뭐야|남았|처리)/.test(t)
  // Status changes are often said without "작업": "레벨 디자인 완료로 바꿔줘", "상태를 보류로 변경해줘".
  const statusChange =
    /(완료|진행중|진행|보류|할일|대기|시작|todo|done)(으로|로|처리|상태)/i.test(t) ||
    /상태(를|좀)?(바꿔|변경|수정)/.test(t) ||
    /(끝났|끝냈|마쳤|다했|완료했)(어|다|음|습니다|요)/.test(t)
  // Mail (Gmail connector): "안 읽은 메일 확인해줘", "철수 메일 읽어줘", "a@b.com에 초안 써줘".
  // Writing help without a recipient goes to the planner too, which answers "none" so it falls back to chat.
  const mail =
    /(메일|이메일|지메일|gmail|편지함|받은편지)/i.test(t) &&
    /(확인|읽어|보여|검색|찾아|알려|왔|온거|있어|있나|초안|써줘|작성|보내|발송|답장)/.test(t)
  // Calendar (Google Calendar connector): "내일 일정 알려줘", "금요일 3시에 치과 일정 잡아줘".
  const calendar =
    /(일정|캘린더|스케줄|약속)/.test(t) &&
    /(알려|보여|확인|잡아|등록|추가|만들어|있어|뭐야|삭제|취소)/.test(t)
  // Other connected apps: an app name plus a verb ("드라이브에서 보고서 찾아줘", "노션 페이지 검색해줘").
  const app =
    APP_WORDS.test(t) &&
    /(찾아|검색|보여|알려|확인|읽어|열어|조회|목록|만들어|작성|추가|등록|올려|업로드|저장|수정|바꿔|삭제|지워|공유|보내|전송|남겨|달아)/.test(t)
  // Daily briefing: "오늘 브리핑", "브리핑해줘", "하루 요약" (today's events, unread mail and open tasks at once).
  const briefing = /(브리핑|하루요약|오늘요약|일일요약)/.test(t)
  // News (web search connector): "AI 뉴스 알려줘", "오늘 주요 기사 보여줘".
  const news = /(뉴스|기사|헤드라인)/.test(t) && /(알려|보여|찾아|검색|확인|요약|뭐|있어|읽어)/.test(t)
  // Reminders: "30분 뒤에 빨래 알려줘", "내일 9시에 깨워줘", "알림 목록 보여줘", "빨래 알림 취소해줘".
  const reminder =
    (/(알림|리마인드|리마인더|알람)/.test(t) && /(등록|추가|맞춰|설정|해줘|해주|보여|목록|뭐|있어|취소|알려)/.test(t)) ||
    /(분|시간)(뒤|후|있다가).*(알려|깨워|말해)/.test(t) ||
    /(\d{1,2}시|정오|자정).*(깨워|알려줘|말해줘)/.test(t)
  // Fine dust is answered by the weather tool: "미세먼지 어때", "공기 안 좋아?", "마스크 써야 해?".
  const dust =
    (/(미세먼지|초미세|황사|공기질|대기질|공기)/.test(t) && /(어때|어떄|알려|확인|보여|뭐|어떻|좋|나빠|나쁘|심해|많아|\?|야|래)/.test(t)) ||
    /마스크(써|쓰|챙겨|필요|껴|끼)/.test(t)
  // Weather (Open-Meteo, no key): "오늘 날씨 어때", "내일 부산 비 와?", "우산 챙겨야 해?", "주말에 추워?".
  const weather =
    (/(날씨|기온|온도|일기예보|예보)/.test(t) && /(어때|어떄|알려|확인|보여|뭐|어떻|좋|나빠|추워|더워|\?|야|래)/.test(t)) ||
    /(비|눈)(와|오|올|내리|내릴)(\?|요|나|까|니|냐|려나|대|래|어|아)/.test(t) ||
    /우산(챙겨|필요|가져|들고)/.test(t) ||
    /(오늘|내일|모레|주말|아침|저녁|밤|밖|날)(에|은|는|이)?(많이|좀|너무)?(추워|더워|춥|덥)/.test(t)
  return (subject && verb) || statusChange || mail || calendar || app || briefing || news || reminder || weather || dust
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
  plan: (command: string, project: string, signal?: AbortSignal, recent: string[] = []) =>
    api<{ kind: 'none' } | { kind: 'run'; run: ActionRun; persistent: boolean }>('/actions/plan', { method: 'POST', body: JSON.stringify({ command, project, recent }), signal }),
  approve: (id: string, via: 'button' | 'voice' = 'button') => api<{ run: ActionRun }>(`/actions/${id}/approve`, { method: 'POST', body: JSON.stringify({ via }) }),
  cancel: (id: string) => api<{ run: ActionRun }>(`/actions/${id}/cancel`, { method: 'POST' }),
  list: () => api<{ runs: ActionRun[]; persistent: boolean }>('/actions'),
}

/** Text form of a run for the chat history and for speaking. */
export function runText(run: ActionRun): string {
  if (run.status === 'pending') return [run.report, ...run.steps.map((s) => `· ${s.description}${s.note ? ` (${s.note})` : ''}`)].join('\n')
  return run.report || RUN_STATUS_KO[run.status]
}

const APPROVE = new Set(['실행', '실행해', '실행해줘', '실행해주세요', '실행할게', '승인', '승인해', '승인할게', '승인합니다', '진행', '진행해', '진행해줘', '응실행', '네실행', '예실행', '그래실행', '좋아실행해'])
const CANCEL = new Set(['취소', '취소해', '취소해줘', '취소할게', '아니', '아니야', '아니요', '아뇨', '하지마', '하지마세요', '그만', '됐어'])

/** Voice approval words. Only an exact short phrase counts, never a sentence that merely contains "실행". */
export function matchApproval(text: string): 'approve' | 'cancel' | null {
  const t = text.replace(/^(자비스|jarvis)(야|아)?/i, '').replace(/[\s.,!?~]/g, '')
  if (APPROVE.has(t)) return 'approve'
  if (CANCEL.has(t)) return 'cancel'
  return null
}

/** Short spoken version of a run: no symbols, at most 3 list items. */
export function spokenSummary(run: ActionRun): string {
  const clean = (x: string) => x.replace(/[✓✗–·\[\]]/g, ' ').replace(/\s+/g, ' ').trim()
  if (run.status === 'pending') {
    const dangerous = run.steps.some((s) => s.risk === 'dangerous')
    const what = run.steps.length === 1 ? clean(run.steps[0].description) : `작업 ${run.steps.length}개`
    return dangerous
      ? `${what}. 위험한 작업이라 화면의 실행 버튼으로만 승인할 수 있어요.`
      : `${what}. 실행할까요? 실행 또는 취소라고 말씀하시거나 버튼을 눌러 주세요.`
  }
  const lines = run.report.split('\n').filter((l) => !l.startsWith('승인 방식'))
  const head = clean(lines[0] ?? '')
  // Links (news results) are shown on screen but not read aloud.
  const itemsOf = (s: ActionStep) => (s.result?.summary ?? '').split('\n').map(clean).filter((x) => x && !/^https?:\/\//i.test(x))
  const cut = (items: string[], n: number) => (items.length > n ? `${items.slice(0, n).join('. ')}. 외 ${items.length - n}개` : items.join('. '))
  // Several steps (a briefing): a little from each step, so mail and tasks aren't cut off by a long calendar.
  const body = run.steps.length > 1 ? run.steps.map((s) => cut(itemsOf(s), 2)).filter(Boolean).join('. ') : cut(run.steps.flatMap(itemsOf), 3)
  return [head, body].filter(Boolean).join('. ') || RUN_STATUS_KO[run.status]
}
