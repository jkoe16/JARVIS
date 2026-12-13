import { Router, type Request, type Response } from 'express'
import type { SupabaseClient } from '@supabase/supabase-js'
import { findProject, mentionedProject, type Project, type ProjectStore, type Task, type TaskStatus } from './projects.js'
import type { ConnectorManager } from './connectors/manager.js'
import type { Capability, ConnectorMode } from './connectors/types.js'

/**
 * Task execution engine 1.0.
 * command -> AI plan (intent, goal, steps) -> validation against the tool allowlist -> approval (for changes)
 * -> execution -> verification by re-reading the data -> report + history.
 * Only tools in TOOLS, plus the capabilities of apps the user connected in the Connector Manager
 * (e.g. gmail.search_mail), can run. No code execution, no files. Sending needs the screen button.
 */

export type Risk = 'read' | 'write' | 'dangerous'
type Args = Record<string, unknown>
type Ctx = { userId: string; store: ProjectStore }
type Checked = { ok: true; args: Args; description: string; note?: string } | { ok: false; error: string }
type Outcome = { summary: string; changed: boolean; data?: unknown }

export type Tool = {
  name: string
  label: string
  risk: Risk
  /** Shown to the planner AI. */
  spec: string
  /** Resolves names to ids and checks everything before anything runs. */
  check(ctx: Ctx, args: Args): Promise<Checked>
  run(ctx: Ctx, args: Args): Promise<Outcome>
  /** Re-reads the data to confirm the change really happened. */
  verify?(ctx: Ctx, args: Args): Promise<boolean>
}

/** verified: true/false after re-reading the data; absent when the tool has no re-read check (app calls). */
export type StepResult = { status: 'pending' | 'succeeded' | 'failed' | 'skipped'; summary?: string; verified?: boolean }
export type Step = { tool: string; label: string; risk: Risk; args: Args; description: string; note?: string; result?: StepResult }
export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'rejected'
export type Run = {
  id: string
  command: string
  intent: string
  goal: string
  status: RunStatus
  needs_approval: boolean
  steps: Step[]
  report: string
  created_at: string
  executed_at?: string | null
}

const PENDING_TTL_MS = 10 * 60 * 1000 // an unapproved plan expires (the data may have changed)
const MAX_STEPS = 5
const VOICE_APPROVAL_MS = 60 * 1000
const TASK_STATUS_KO: Record<TaskStatus, string> = { todo: '할 일', doing: '진행 중', done: '완료', on_hold: '보류' }
const PROJECT_STATUS_KO: Record<string, string> = { active: '진행 중', on_hold: '보류', done: '완료' }
const STATUS_ALIASES: Record<string, TaskStatus> = {
  todo: 'todo', '할일': 'todo', '대기': 'todo', '예정': 'todo',
  doing: 'doing', '진행': 'doing', '진행중': 'doing', '시작': 'doing',
  done: 'done', '완료': 'done', '끝': 'done', '끝남': 'done', '완료됨': 'done',
  on_hold: 'on_hold', '보류': 'on_hold', '중단': 'on_hold', '홀드': 'on_hold',
}
const norm = (s: string) => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '')
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const taskStatus = (v: unknown): TaskStatus | null => STATUS_ALIASES[norm(String(v ?? ''))] ?? null

function bigramSim(a: string, b: string) {
  const g = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)))
  const x = g(norm(a))
  const y = g(norm(b))
  if (!x.size || !y.size) return norm(a) === norm(b) ? 1 : 0
  let n = 0
  for (const v of x) if (y.has(v)) n++
  return (2 * n) / (x.size + y.size)
}

async function resolveProject(ctx: Ctx, name: unknown): Promise<{ project: Project } | { error: string }> {
  const projects = await ctx.store.listProjects(ctx.userId)
  const n = str(name, 60)
  const project = n ? (findProject(projects, n) ?? mentionedProject(projects, n)) : undefined
  if (project) return { project }
  const known = projects.slice(0, 8).map((p) => p.name).join(', ')
  return { error: n ? `'${n}' 프로젝트를 찾을 수 없습니다.${known ? ` 있는 프로젝트: ${known}` : ' 등록된 프로젝트가 없습니다.'}` : '어느 프로젝트인지 알려 주세요.' }
}

/** Finds one task by id or title (exact, contained, then similar). Ambiguous matches are an error, never a guess. */
export function matchTask(tasks: Task[], ref: string): { task: Task } | { error: string } {
  const r = norm(ref)
  if (!r) return { error: '어떤 작업인지 알려 주세요.' }
  const byId = tasks.find((t) => t.id === ref)
  if (byId) return { task: byId }
  const exact = tasks.filter((t) => norm(t.title) === r)
  if (exact.length === 1) return { task: exact[0] }
  const contains = tasks.filter((t) => norm(t.title).includes(r) || (r.length >= 4 && r.includes(norm(t.title))))
  const pool = contains.length ? contains : tasks.filter((t) => bigramSim(t.title, ref) >= 0.6)
  if (pool.length === 1) return { task: pool[0] }
  if (pool.length > 1) return { error: `'${ref}'에 해당하는 작업이 여러 개입니다: ${pool.slice(0, 5).map((t) => t.title).join(', ')}. 정확한 이름으로 말해 주세요.` }
  return { error: `'${ref}' 작업을 찾을 수 없습니다.` }
}

const sameTitle = (a: string, b: string) => norm(a) === norm(b) || bigramSim(a, b) >= 0.85

/** The allowlist. Anything not here can't run. */
export const TOOLS: Tool[] = [
  {
    name: 'list_projects',
    label: '프로젝트 목록 조회',
    risk: 'read',
    spec: 'list_projects {} — 사용자의 프로젝트 목록과 상태, 남은 작업 수',
    async check() {
      return { ok: true, args: {}, description: '프로젝트 목록과 상태 조회' }
    },
    async run(ctx) {
      const projects = (await ctx.store.listProjects(ctx.userId)).slice(0, 20)
      if (!projects.length) return { summary: '등록된 프로젝트가 없습니다.', changed: false, data: [] }
      const rows = await Promise.all(
        projects.map(async (p) => {
          const tasks = await ctx.store.listTasks(ctx.userId, p.id)
          return { name: p.name, status: p.status, open: tasks.filter((t) => t.status !== 'done').length, last_work: p.last_work }
        }),
      )
      return {
        summary: rows.map((r) => `· ${r.name} (${PROJECT_STATUS_KO[r.status] ?? r.status}) 남은 작업 ${r.open}개${r.last_work ? ` · 최근: ${r.last_work}` : ''}`).join('\n'),
        changed: false,
        data: rows,
      }
    },
  },
  {
    name: 'list_tasks',
    label: '작업 목록 조회',
    risk: 'read',
    spec: 'list_tasks {"project": "프로젝트 이름", "status": "todo|doing|done|on_hold|open (선택, open은 완료 안 된 작업 전부)"} — 프로젝트의 작업 목록',
    async check(ctx, args) {
      const r = await resolveProject(ctx, args.project)
      if ('error' in r) return { ok: false, error: r.error }
      const open = norm(String(args.status ?? '')) === 'open'
      const status = args.status && !open ? taskStatus(args.status) : null
      if (args.status && !open && !status) return { ok: false, error: `알 수 없는 상태입니다: ${String(args.status)}` }
      return {
        ok: true,
        args: { projectId: r.project.id, project: r.project.name, status: open ? 'open' : status },
        description: `'${r.project.name}' 작업 목록 조회${open ? ' (남은 작업)' : status ? ` (${TASK_STATUS_KO[status]})` : ''}`,
      }
    },
    async run(ctx, args) {
      const keep = (t: { status: TaskStatus }) => !args.status || (args.status === 'open' ? t.status !== 'done' : t.status === args.status)
      const tasks = (await ctx.store.listTasks(ctx.userId, String(args.projectId))).filter(keep)
      const what = args.status === 'open' ? '남은 ' : args.status ? `${TASK_STATUS_KO[args.status as TaskStatus]} ` : ''
      if (!tasks.length) return { summary: `'${args.project}'에 ${what}작업이 없습니다.`, changed: false, data: [] }
      return { summary: tasks.map((t) => `· [${TASK_STATUS_KO[t.status]}] ${t.title}`).join('\n'), changed: false, data: tasks.map((t) => ({ title: t.title, status: t.status })) }
    },
  },
  {
    name: 'add_task',
    label: '새 작업 등록',
    risk: 'write',
    spec: 'add_task {"project": "프로젝트 이름", "title": "작업 내용", "status": "todo|doing (선택, 기본 todo)"} — 작업 등록',
    async check(ctx, args) {
      const r = await resolveProject(ctx, args.project)
      if ('error' in r) return { ok: false, error: r.error }
      const title = str(args.title, 200)
      if (!title) return { ok: false, error: '등록할 작업 내용이 없습니다.' }
      const status = args.status ? taskStatus(args.status) : 'todo'
      if (!status) return { ok: false, error: `알 수 없는 상태입니다: ${String(args.status)}` }
      const dup = (await ctx.store.listTasks(ctx.userId, r.project.id)).find((t) => sameTitle(t.title, title))
      return {
        ok: true,
        args: { projectId: r.project.id, project: r.project.name, title, status },
        description: `'${r.project.name}'에 작업 등록: ${title}${status !== 'todo' ? ` (${TASK_STATUS_KO[status]})` : ''}`,
        ...(dup ? { note: `이미 '${dup.title}' 작업이 있어 건너뜁니다.` } : {}),
      }
    },
    async run(ctx, args) {
      const projectId = String(args.projectId)
      const title = String(args.title)
      const dup = (await ctx.store.listTasks(ctx.userId, projectId)).find((t) => sameTitle(t.title, title))
      if (dup) return { summary: `이미 등록된 작업입니다: ${dup.title} (중복 등록 안 함)`, changed: false }
      try {
        await ctx.store.addTask(ctx.userId, projectId, title, args.status as TaskStatus)
      } catch (err) {
        if ((err as { code?: string }).code === '23505') return { summary: `이미 등록된 작업입니다: ${title} (중복 등록 안 함)`, changed: false }
        throw err
      }
      await ctx.store.updateProject(ctx.userId, projectId, { touch: true })
      return { summary: `'${args.project}'에 '${title}' 작업을 등록했습니다.`, changed: true }
    },
    async verify(ctx, args) {
      return (await ctx.store.listTasks(ctx.userId, String(args.projectId))).some((t) => sameTitle(t.title, String(args.title)))
    },
  },
  {
    name: 'set_task_status',
    label: '작업 상태 변경',
    risk: 'write',
    spec: 'set_task_status {"project": "프로젝트 이름", "task": "기존 작업 이름", "status": "todo|doing|done|on_hold"} — 기존 작업의 상태 변경',
    async check(ctx, args) {
      const r = await resolveProject(ctx, args.project)
      if ('error' in r) return { ok: false, error: r.error }
      const status = taskStatus(args.status)
      if (!status) return { ok: false, error: `바꿀 상태를 알 수 없습니다: ${String(args.status ?? '')}` }
      const m = matchTask(await ctx.store.listTasks(ctx.userId, r.project.id), str(args.task, 200))
      if ('error' in m) return { ok: false, error: m.error }
      return {
        ok: true,
        args: { projectId: r.project.id, project: r.project.name, taskId: m.task.id, task: m.task.title, status },
        description: `'${r.project.name}'의 '${m.task.title}' 상태 변경: ${TASK_STATUS_KO[m.task.status]} → ${TASK_STATUS_KO[status]}`,
        ...(m.task.status === status ? { note: '이미 같은 상태라 바뀌는 것이 없습니다.' } : {}),
      }
    },
    async run(ctx, args) {
      const task = (await ctx.store.listTasks(ctx.userId, String(args.projectId))).find((t) => t.id === args.taskId)
      if (!task) throw new Error('작업이 더 이상 존재하지 않습니다.')
      const status = args.status as TaskStatus
      if (task.status === status) return { summary: `'${task.title}'는 이미 ${TASK_STATUS_KO[status]} 상태입니다.`, changed: false }
      await ctx.store.setTaskStatus(ctx.userId, task.id, status)
      await ctx.store.updateProject(ctx.userId, String(args.projectId), { touch: true })
      return { summary: `'${task.title}' 상태를 ${TASK_STATUS_KO[status]}(으)로 바꿨습니다.`, changed: true }
    },
    async verify(ctx, args) {
      const task = (await ctx.store.listTasks(ctx.userId, String(args.projectId))).find((t) => t.id === args.taskId)
      return task?.status === args.status
    },
  },
]
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]))

// ---- app connector tools (Connector Manager capabilities as engine tools) ----

const SCOPE_KO: Record<string, string> = { read: '조회', write: '작성', dangerous: '발송·삭제' }
const argName = (desc: string) => desc.split(' (')[0]

/** Only the arguments the capability declares; strings trimmed, numbers kept. */
function pickArgs(cap: Capability, args: Args): Args {
  const out: Args = {}
  for (const k of Object.keys(cap.args ?? {})) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 20_000)
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

/** What the approval card shows: every argument in full enough to know what will be sent. */
function describeCall(app: string, cap: Capability, args: Args): string {
  const lines = Object.entries(args).map(([k, v]) => {
    const text = String(v)
    return `  ${argName(cap.args?.[k] ?? k)}: ${text.length > 600 ? `${text.slice(0, 600)}…` : text}`
  })
  return [`${app} ${cap.label}`, ...lines].join('\n')
}

/** Readable result: mail lists as lines, a read mail with its body, events as "when title". */
function formatResult(summary: string, data: unknown): string {
  if (Array.isArray(data) && data.length && data.every((x) => x && typeof x === 'object' && 'when' in x && 'summary' in x)) {
    const rows = (data as { when?: string; summary?: string; location?: string }[]).map((e) => `· ${e.when} ${e.summary}${e.location ? ` @${e.location}` : ''}`)
    return [summary, ...rows].join('\n')
  }
  if (Array.isArray(data) && data.length && data.every((x) => x && typeof x === 'object' && 'subject' in x)) {
    const rows = (data as { from?: string; subject?: string; unread?: boolean }[]).map(
      (m) => `· ${m.unread ? '[안읽음] ' : ''}${(m.from ?? '').replace(/\s*<[^>]*>/, '') || '(보낸 사람 없음)'} — ${m.subject || '(제목 없음)'}`,
    )
    return [summary, ...rows].join('\n')
  }
  const d = data as { body?: unknown; truncated?: boolean } | undefined
  if (d && typeof d.body === 'string') {
    const body = d.body.length > 1500 ? `${d.body.slice(0, 1500)}…` : d.body
    return `${summary}\n${body || '(본문 없음)'}${d.truncated ? '\n(본문이 길어 일부만 표시)' : ''}`
  }
  return summary
}

function connectorError(app: string, cap: Capability, r: { error?: string; code?: string }): string {
  if (r.code === 'not_connected') return `${app}이(가) 연결되어 있지 않습니다. 상단 '앱' 버튼에서 ${app}을(를) 연결하세요.`
  if (r.code === 'permission_denied') return `${app} '${SCOPE_KO[cap.scope] ?? cap.scope}' 권한이 꺼져 있습니다. 상단 '앱' 버튼에서 권한을 켜고 다시 연결하세요.`
  if (r.code === 'auth_required') return `${app} 로그인이 만료되었거나 추가 승인이 필요합니다. 상단 '앱' 버튼에서 Google에 다시 로그인하세요.`
  return r.error ?? `${app} 실행 중 오류가 발생했습니다.`
}

/** One engine tool per app capability. Checks and runs go through the Connector Manager (connection, permission, timeout, log). */
export function connectorTool(manager: ConnectorManager, appId: string, app: string, cap: Capability): Tool {
  const argSpec = JSON.stringify(Object.fromEntries(Object.entries(cap.args ?? {})))
  return {
    name: `${appId}.${cap.name}`,
    label: `${app} ${cap.label}`,
    risk: cap.risk,
    spec: `${appId}.${cap.name} ${argSpec} — ${app} ${cap.label}${cap.risk === 'dangerous' ? ' (화면 버튼 승인 필요)' : ''}`,
    async check(ctx, args) {
      const clean = pickArgs(cap, args)
      const v = manager.validate(ctx.userId, { connector: appId, capability: cap.name, args: clean })
      if (!v.ok) return { ok: false, error: connectorError(app, cap, v) }
      return { ok: true, args: clean, description: describeCall(app, cap, clean) }
    },
    async run(ctx, args) {
      // The engine's approval card was the user's approval; the manager still re-checks connection and permission.
      const out = await manager.executeApproved(ctx.userId, { connector: appId, capability: cap.name, args })
      if (out.status === 'rejected') throw new Error(connectorError(app, cap, out))
      if (out.status !== 'done') throw new Error('예상하지 못한 실행 상태입니다.')
      const r = out.results[0]
      if (r.status !== 'succeeded') throw new Error(connectorError(app, cap, r))
      return { summary: formatResult(r.summary ?? '완료', r.data), changed: cap.risk !== 'read' }
    },
  }
}

/** Things JARVIS must not do (or not without a dedicated, approved tool). Requests for them are refused. */
// Only requests ("삭제해줘"), not task names that contain the word ("결제 기능", "삭제 버튼").
const BLOCKED = /((문자|카톡|메시지).{0,10}(보내|전송|발송)|삭제|지워|포맷|송금|결제|이체|업로드|외부.{0,4}(전송|공유)|(코드|명령어|스크립트|프로그램).{0,6}(실행|돌려)|파일.{0,6}(열어|만들어|수정해|옮겨|복사해)|컴퓨터.{0,6}(꺼|종료|재시작|제어))\s?(해|줘|주세요|하세요|해라|하자|할래|$)/
/** Mail sending: allowed only through a connected mail app's send tool (always approved with the screen button). */
const MAIL_SEND = /(메일|이메일|답장).{0,10}(보내|전송|발송)\s?(해|줘|주세요|하세요|해라|하자|할래|$)/
/** Calendar event deletion: allowed only through a connected calendar's delete tool (always approved with the screen button). */
const CAL_DELETE = /(일정|캘린더|스케줄|약속).{0,15}(삭제|지워|취소)/

const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토']
/** "2026-12-06 (일)" in Asia/Seoul (UTC+9, no daylight saving time). */
export function seoulToday(now: Date): string {
  const k = new Date(now.getTime() + 9 * 3600_000)
  return `${k.toISOString().slice(0, 10)} (${WEEKDAY_KO[k.getUTCDay()]})`
}

/** Today's date and the current time in Seoul, e.g. '2026-12-07 (월) 10:00' (for AI prompts). */
export function seoulNow(now: Date): string {
  const k = new Date(now.getTime() + 9 * 3600_000)
  return `${seoulToday(now)} ${k.toISOString().slice(11, 16)}`
}

export const PLANNER_PROMPT = `너는 JARVIS의 작업 계획기다. 사용자 명령을 보고 아래 [도구]만으로 실행 계획을 JSON으로 만든다.
출력 형식 (JSON 하나만):
{"intent": "action" | "none" | "unsupported", "goal": "사용자가 원하는 결과 한 줄", "steps": [{"tool": "도구 이름", "args": {...}}], "message": "unsupported일 때 이유"}
사용할 수 있는 도구는 [도구]에 적힌 것뿐이다. 다른 도구 이름을 만들지 않는다.
규칙:
- 명령이 [도구]로 할 수 있는 일(프로젝트/작업 조회·등록·상태 변경, 연결된 앱 기능)이면 intent "action".
- 작업 상태 변경은 지원되는 기능이다: "완료로 바꿔줘", "끝났어", "진행 중으로", "보류해줘", "상태 변경해줘" 등은 set_task_status로 계획한다 (완료=done, 진행 중/시작=doing, 보류=on_hold, 할 일=todo). 절대 unsupported로 하지 않는다.
- "실행 엔진을 사용해서", "승인 카드를 만들어줘", "실제로 실행해줘" 같은 표현은 무시하고 실제 요청(조회/등록/상태 변경)만 계획한다. 승인 절차는 시스템이 알아서 처리한다.
- 일반 대화, 질문, 조언 요청(예: "작업 순서를 어떻게 정할까?", "이메일 문구 좀 다듬어줘")이면 intent "none", steps [].
- 메일([도구]에 gmail.* 가 있을 때):
  · 메일 확인/검색은 gmail.search_mail. query는 Gmail 검색 문법 (안 읽은 메일 is:unread, 보낸 사람 from:이름, 제목 subject:단어, 오늘 newer_than:1d, 이번 주 newer_than:7d). 개수 말이 없으면 max 5.
  · 특정 메일 읽기는 gmail.read_mail에 query로 찾는다 (예: "철수 메일 읽어줘" → {"query":"from:철수"}). id는 모르면 쓰지 않는다.
  · 초안 작성은 gmail.draft_mail, 발송은 gmail.send_mail. to는 사용자가 말한 이메일 주소만 쓴다. 주소를 모르면 intent "clarify"로 주소를 묻는다. 지어내지 않는다.
  · 사용자가 "보내", "발송"이라고 하지 않았으면 send_mail을 쓰지 않는다 (초안이면 draft_mail).
  · 제목·본문은 사용자가 말한 내용을 바탕으로 정중하게 쓴다.
- 일정([도구]에 google-calendar.* 가 있을 때):
  · 날짜는 [오늘]을 기준으로 계산해 YYYY-MM-DD, 시간은 YYYY-MM-DDTHH:mm (한국 시간)으로 쓴다. "금요일"은 오늘 이후 가장 가까운 금요일. 오후 3시 = 15:00.
  · 일정 확인은 google-calendar.list_events. 하루만이면 from과 to에 같은 날짜. 날짜 말이 없으면 from, to를 비운다 (오늘부터 7일).
  · 일정 등록은 google-calendar.create_event. 시간을 말하지 않았으면 start에 날짜만 쓴다 (종일). 끝 시간을 말하지 않았으면 end를 비운다 (1시간). 참석자 초대는 하지 않는다.
  · 일정 삭제는 사용자가 "삭제", "지워", "취소"라고 할 때만 google-calendar.delete_event에 query(일정 제목)와 아는 경우 date로 계획한다.
- 알림([도구]에 add_reminder가 있을 때. "알려줘", "깨워줘", "리마인드"가 시간과 함께 나오면 알림이다):
  · "30분 뒤", "2시간 후"처럼 상대 시간이면 in_minutes(분)만 쓴다 (2시간 = 120). 시각을 말하면 at에 YYYY-MM-DDTHH:mm (한국 시간)을 [오늘] 기준으로 계산해 쓴다. 둘 다 쓰지 않는다.
  · "내일 9시"처럼 오전·오후가 없으면 [오늘]의 지금 시간 이후 가장 가까운 시각으로 정한다. 시간을 말하지 않았으면 intent "clarify", message "몇 시에 알려 드릴까요?".
  · text는 알릴 내용만 짧게 ("빨래 꺼내기"). 알림 목록은 list_reminders, 알림 취소는 cancel_reminder {"text": 알림 내용}.
- 뉴스([도구]에 web-search.search_news가 있을 때): 뉴스·기사 찾기는 web-search.search_news. query는 사용자가 말한 주제 (예: "AI 뉴스 알려줘" → {"query":"AI"}). 주제 없이 "오늘 뉴스", "주요 뉴스"만 말하면 query를 생략한다 ({}). 개수를 말하면 max에 쓴다.
- 웹 검색([도구]에 web-search.search_web이 있을 때): "검색해줘", "인터넷에서 찾아줘"는 web-search.search_web. query는 찾을 내용만 짧게 쓴다. 메일·파일·뉴스·영상·연락처처럼 다른 앱을 말했으면 그 앱의 도구를 쓴다.
- 카카오톡([도구]에 kakaotalk.send_to_me가 있을 때): "카톡으로 보내줘", "나한테 카톡 보내줘"는 kakaotalk.send_to_me. 사용자 본인에게만 보낼 수 있다. 다른 사람에게 보내 달라고 하면 intent "unsupported", message "카카오톡은 나에게 보내기만 지원합니다.". text는 사용자가 말한 내용이다. 날씨·일정처럼 다른 도구로 조회한 결과를 보내 달라고 하면, 앞 단계 결과를 넣을 수 없으므로 intent "clarify", message "먼저 조회한 뒤, 보낼 내용을 말씀해 주세요.".
- Google 할 일(google-tasks.*)은 사용자가 "구글 할 일", "구글 태스크"라고 말했을 때만 쓴다. 그냥 "작업", "할 일"은 프로젝트 작업 도구를 쓴다.
- 날씨·미세먼지([도구]에 get_weather가 있을 때. "날씨", "기온", "비 와?", "우산 필요해?", "추워?", "미세먼지", "공기 어때", "마스크 써야 해?"):
  · 미세먼지·초미세먼지·공기 질문도 get_weather로 계획한다 (답에 미세먼지가 함께 나온다).
  · get_weather 하나로 계획한다. place는 사용자가 말한 지역 (말하지 않았으면 비운다). date는 [오늘] 기준으로 계산한 YYYY-MM-DD ("내일" = [오늘]+1일, "토요일" = 오늘 이후 가장 가까운 토요일). 오늘이면 비운다.
  · 7일보다 먼 날짜나 지난 날짜도 그대로 계획한다 (도구가 안내한다). "서울이랑 부산 날씨"처럼 지역이 여럿이면 지역마다 단계를 나눈다.
- 브리핑("오늘 브리핑", "브리핑해줘", "하루 요약", "아침 브리핑"):
  · [도구]에 있는 조회 도구만으로 한 번에 계획한다. 아래 중 [도구]에 있는 것만, 이 순서로 쓴다.
    get_weather {} → google-calendar.list_events (from과 to에 [오늘] 날짜) → gmail.search_mail {"query":"is:unread newer_than:1d","max":5} → [현재 프로젝트]가 있으면 list_tasks {"project": [현재 프로젝트], "status":"open"}, 없으면 list_projects.
  · 브리핑에는 등록·삭제·발송 도구를 쓰지 않는다. [연결 안 된 앱]이 있어도 연결된 것만으로 계획한다.
  · 쓸 수 있는 조회 도구가 하나도 없으면 intent "unsupported", message에 "브리핑할 앱이 연결되어 있지 않습니다. 상단 '앱' 버튼에서 Google Calendar나 Gmail을 연결하세요."
- [연결 안 된 앱]에 있는 앱이나 기능이 필요한 요청이면 intent "unsupported", message에 "<앱>이 연결되어 있지 않습니다(또는 <기능> 권한이 꺼져 있습니다). 상단 '앱' 버튼에서 연결하세요."
- 연결된 앱 도구(이름이 "앱.기능" 형태)로 할 수 있는 일이면 그 도구를 쓴다. 인자는 [도구]의 설명을 따르고, 모르는 값(이메일, ID, 채널 등)은 지어내지 말고 intent "clarify"로 묻는다.
- 삭제·업로드·공유·전송·댓글 같은 위험한 앱 도구는 사용자가 그 동작을 분명히 말했을 때만 쓴다.
- [도구]에 없는 일(파일, 삭제, 외부 전송, 코드 실행, 기기 제어 등)이면 intent "unsupported".
- 도구 이름과 인자 이름은 [도구]에 적힌 것만 쓴다. 단계는 최대 ${MAX_STEPS}개.
- 프로젝트 이름은 [프로젝트]에 있는 이름을 그대로 쓴다. 명령에 프로젝트가 없으면 [현재 프로젝트]를 쓴다.
- 상태 변경의 task는 [작업]에 있는 작업 이름을 그대로 쓴다. 없는 작업을 지어내지 않는다.
- 사용자가 말하지 않은 작업을 추가하지 않는다.
- "그거", "방금 추가한 거", "그 작업"은 [최근 대화]를 보고 어떤 작업인지 찾는다. 찾을 수 없거나 여러 개라 애매하면 intent "clarify", message에 무엇을 확인할지 짧은 질문을 쓴다. 추측하지 않는다.
- 여러 요청은 말한 순서대로 단계로 나눈다. 같은 명령에서 새로 등록하는 작업의 상태도 바꿀 수 있다 (등록 단계 다음에 상태 변경 단계).
예시 ([현재 프로젝트]가 "앱"이고 [작업]에 "로그인(할 일)"이 있을 때):
- "로그인 끝났어" → {"intent":"action","goal":"로그인 완료","steps":[{"tool":"set_task_status","args":{"project":"앱","task":"로그인","status":"done"}}]}
- "결제랑 알림 추가하고 결제는 진행 중으로" → {"intent":"action","goal":"작업 2개 등록, 결제 진행","steps":[{"tool":"add_task","args":{"project":"앱","title":"결제"}},{"tool":"add_task","args":{"project":"앱","title":"알림"}},{"tool":"set_task_status","args":{"project":"앱","task":"결제","status":"doing"}}]}
- "남은 거 뭐 있어?" → {"intent":"action","goal":"남은 작업 조회","steps":[{"tool":"list_tasks","args":{"project":"앱","status":"todo"}}]}
- "작업 순서 어떻게 정하면 좋을까?" → {"intent":"none","steps":[]}
예시 (Gmail이 연결되어 있을 때):
- "안 읽은 메일 확인해줘" → {"intent":"action","goal":"안 읽은 메일 확인","steps":[{"tool":"gmail.search_mail","args":{"query":"is:unread","max":5}}]}
- "김팀장 메일 읽어줘" → {"intent":"action","goal":"김팀장 메일 읽기","steps":[{"tool":"gmail.read_mail","args":{"query":"from:김팀장"}}]}
- "a@b.com에 내일 회의 2시로 변경됐다고 초안 써줘" → {"intent":"action","goal":"회의 변경 안내 초안","steps":[{"tool":"gmail.draft_mail","args":{"to":"a@b.com","subject":"내일 회의 시간 변경 안내","body":"안녕하세요.\\n내일 회의 시간이 2시로 변경되었습니다.\\n감사합니다."}}]}
예시 (Google Calendar가 연결되어 있고 [오늘]이 2026-12-07 (월)일 때):
- "내일 일정 알려줘" → {"intent":"action","goal":"내일 일정 확인","steps":[{"tool":"google-calendar.list_events","args":{"from":"2026-12-08","to":"2026-12-08"}}]}
- "금요일 3시에 치과 일정 잡아줘" → {"intent":"action","goal":"치과 일정 등록","steps":[{"tool":"google-calendar.create_event","args":{"summary":"치과","start":"2026-12-11T15:00"}}]}
예시 ([오늘]이 2026-12-07 (월) 10:00일 때):
- "30분 뒤에 빨래 꺼내라고 알려줘" → {"intent":"action","goal":"빨래 알림","steps":[{"tool":"add_reminder","args":{"text":"빨래 꺼내기","in_minutes":30}}]}
- "내일 아침 9시에 회의 준비 알려줘" → {"intent":"action","goal":"회의 준비 알림","steps":[{"tool":"add_reminder","args":{"text":"회의 준비","at":"2026-12-08T09:00"}}]}
예시 (웹 검색이 연결되어 있을 때):
- "인공지능 뉴스 3개 알려줘" → {"intent":"action","goal":"인공지능 뉴스","steps":[{"tool":"web-search.search_news","args":{"query":"인공지능","max":3}}]}
예시 (날씨, [오늘]이 2026-12-07 (월)일 때):
- "오늘 날씨 어때?" → {"intent":"action","goal":"오늘 날씨","steps":[{"tool":"get_weather","args":{}}]}
- "오늘 미세먼지 어때?" → {"intent":"action","goal":"오늘 미세먼지","steps":[{"tool":"get_weather","args":{}}]}
- "내일 부산 비 와?" → {"intent":"action","goal":"내일 부산 날씨","steps":[{"tool":"get_weather","args":{"place":"부산","date":"2026-12-08"}}]}
예시 (Google Calendar와 Gmail이 연결되어 있고 [오늘]이 2026-12-07 (월), [현재 프로젝트]가 "앱"일 때):
- "오늘 브리핑" → {"intent":"action","goal":"오늘 브리핑","steps":[{"tool":"get_weather","args":{}},{"tool":"google-calendar.list_events","args":{"from":"2026-12-07","to":"2026-12-07"}},{"tool":"gmail.search_mail","args":{"query":"is:unread newer_than:1d","max":5}},{"tool":"list_tasks","args":{"project":"앱","status":"open"}}]}`

export interface RunStore {
  persistent: boolean
  create(userId: string, run: Omit<Run, 'id' | 'created_at'>): Promise<Run>
  get(userId: string, id: string): Promise<Run | null>
  /** Atomically moves a run from one status to another; null if it wasn't in `from` (duplicate/late request). */
  transition(userId: string, id: string, from: RunStatus, to: RunStatus): Promise<Run | null>
  save(userId: string, run: Run): Promise<void>
  list(userId: string, limit: number): Promise<Run[]>
}

export function memoryRunStore(): RunStore {
  const runs = new Map<string, Run & { user_id: string }>()
  return {
    persistent: false,
    async create(userId, run) {
      const r = { ...run, id: crypto.randomUUID(), created_at: new Date().toISOString(), user_id: userId }
      runs.set(r.id, r)
      if (runs.size > 500) runs.delete(runs.keys().next().value!)
      return structuredClone(r)
    },
    async get(userId, id) {
      const r = runs.get(id)
      return r && r.user_id === userId ? structuredClone(r) : null
    },
    async transition(userId, id, from, to) {
      const r = runs.get(id)
      if (!r || r.user_id !== userId || r.status !== from) return null
      r.status = to
      return structuredClone(r)
    },
    async save(userId, run) {
      const r = runs.get(run.id)
      if (r && r.user_id === userId) runs.set(run.id, { ...run, user_id: userId })
    },
    async list(userId, limit) {
      return [...runs.values()].filter((r) => r.user_id === userId).reverse().slice(0, limit).map((r) => structuredClone(r))
    },
  }
}

const COLS = 'id, command, intent, goal, status, needs_approval, steps, report, created_at, executed_at'
type DbResult<T> = { data: T; error: { message: string; code?: string } | null }
function check<T>(r: DbResult<T>): T {
  if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code })
  return r.data
}
export function supabaseRunStore(db: SupabaseClient): RunStore {
  return {
    persistent: true,
    async create(userId, run) {
      return check(await db.from('action_runs').insert({ ...run, user_id: userId }).select(COLS).single()) as Run
    },
    async get(userId, id) {
      return (check(await db.from('action_runs').select(COLS).eq('id', id).eq('user_id', userId).maybeSingle()) as Run | null) ?? null
    },
    async transition(userId, id, from, to) {
      const rows = check(await db.from('action_runs').update({ status: to }).eq('id', id).eq('user_id', userId).eq('status', from).select(COLS)) as Run[]
      return rows?.[0] ?? null
    },
    async save(userId, run) {
      const { id, status, steps, report, executed_at } = run
      check(await db.from('action_runs').update({ status, steps, report, executed_at }).eq('id', id).eq('user_id', userId))
    },
    async list(userId, limit) {
      return (check(await db.from('action_runs').select(COLS).eq('user_id', userId).order('created_at', { ascending: false }).limit(limit)) ?? []) as Run[]
    },
  }
}

/** Uses the DB table when it exists (004_actions.sql); otherwise keeps history in server memory. */
function fallbackRunStore(primary: RunStore | null): RunStore & { usingFallback(): boolean } {
  const mem = memoryRunStore()
  let useMem = !primary
  const missing = (err: unknown) => {
    const e = err as { code?: string; message?: string }
    return e.code === '42P01' || e.code === 'PGRST205' || /action_runs/.test(e.message ?? '')
  }
  const call =
    <K extends keyof RunStore>(k: K) =>
    async (...a: unknown[]) => {
      if (!useMem) {
        try {
          return await (primary![k] as (...x: unknown[]) => Promise<unknown>)(...a)
        } catch (err) {
          if (!missing(err)) throw err
          console.error('[actions] action_runs table missing: run 004_actions.sql. Using in-memory history.')
          useMem = true
        }
      }
      return (mem[k] as (...x: unknown[]) => Promise<unknown>)(...a)
    }
  return {
    get persistent() {
      return !useMem
    },
    create: call('create') as RunStore['create'],
    get: call('get') as RunStore['get'],
    transition: call('transition') as RunStore['transition'],
    save: call('save') as RunStore['save'],
    list: call('list') as RunStore['list'],
    usingFallback: () => useMem,
  }
}

function parsePlan(raw: string): { intent: string; goal: string; steps: { tool: string; args: Args }[]; message: string } {
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '{}')
  } catch {
    /* treated as no plan */
  }
  const steps = Array.isArray(data.steps) ? data.steps : []
  return {
    intent: str(data.intent, 20),
    goal: str(data.goal, 200),
    message: str(data.message, 300),
    steps: steps
      .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object')
      .map((s) => ({ tool: str(s.tool, 40), args: s.args && typeof s.args === 'object' ? (s.args as Args) : {} })),
  }
}

export function createActions(opts: {
  store: ProjectStore | null
  db?: SupabaseClient | null
  runs?: RunStore
  generateJson: (system: string, user: string) => Promise<string>
  describeError?: (err: unknown) => string
  /** Connected apps become tools. Only 'real' apps by default (mock apps are for tests). */
  connectors?: ConnectorManager
  connectorModes?: ConnectorMode[]
  /** Clock for the planner's [오늘] line (tests). */
  now?: () => Date
  /** More allowlisted tools that don't need the project DB (e.g. reminders, weather). */
  extraTools?: Tool[]
}) {
  const { store, generateJson, connectors } = opts
  const connectorModes = opts.connectorModes ?? ['real']
  const describe = (err: unknown) => opts.describeError?.(err) ?? (err instanceof Error ? err.message : '알 수 없는 오류')
  const runs = opts.runs ?? fallbackRunStore(opts.db ? supabaseRunStore(opts.db) : null)
  const ctxFor = (userId: string): Ctx => ({ userId, store: store as ProjectStore }) // project tools are offered only when store exists

  /**
   * Tools for this user. planner: what the planner AI may use (project tools if the DB is set, plus capabilities
   * of connected apps). all: also apps that are not connected, so a step planned earlier fails with a clear reason.
   */
  function toolsFor(userId: string) {
    const apps = connectors ? connectors.list(userId).filter((c) => connectorModes.includes(c.mode)) : []
    const appTools = apps.flatMap((a) =>
      a.capabilities.map((cap) => ({ usable: a.state === 'connected' && a.grantedScopes.includes(cap.scope), tool: connectorTool(connectors!, a.id, a.name, cap) })),
    )
    const base = [...(store ? TOOLS : []), ...(opts.extraTools ?? [])]
    const off = apps.flatMap((a) =>
      a.state !== 'connected'
        ? [`${a.name} (${a.capabilities.map((c) => c.label).join(', ')})`]
        : a.capabilities.filter((c) => !a.grantedScopes.includes(c.scope)).map((c) => `${a.name} ${c.label} (권한 꺼짐)`),
    )
    return {
      planner: [...base, ...appTools.filter((x) => x.usable).map((x) => x.tool)],
      all: new Map([...base, ...appTools.map((x) => x.tool)].map((t) => [t.name, t])),
      off,
    }
  }

  function report(run: Run): string {
    if (run.status === 'rejected') return run.report
    const lines = run.steps.map((s) => {
      const r = s.result
      const mark = r?.status === 'succeeded' ? '✓' : r?.status === 'failed' ? '✗' : r?.status === 'skipped' ? '–' : '·'
      const check = r?.status === 'succeeded' && s.risk !== 'read' && r.verified !== undefined ? (r.verified ? ' (저장 확인됨)' : ' (확인 실패)') : ''
      return `${mark} ${s.label}: ${r?.summary ?? s.description}${check}`
    })
    const ok = run.steps.filter((s) => s.result?.status === 'succeeded').length
    const bad = run.steps.filter((s) => s.result?.status === 'failed')
    const n = run.steps.length
    const head =
      run.status === 'succeeded'
        ? `작업을 완료했습니다.${n > 1 ? ` (${n}단계 모두 성공)` : ''}`
        : run.status === 'failed'
          ? `${n}단계 중 ${ok}개 성공, ${bad.length}개 실패${bad[0]?.result?.summary ? `: ${bad[0].result.summary}` : ''}`
          : ''
    return [head, ...lines].filter(Boolean).join('\n')
  }

  async function execute(userId: string, run: Run, via?: 'button' | 'voice'): Promise<Run> {
    const ctx = ctxFor(userId)
    const tools = toolsFor(userId).all
    let failed = false
    for (const step of run.steps) {
      // Checked at planning and already failed (read-only plans only, e.g. one app of a briefing).
      if (step.result?.status === 'failed') {
        failed = true
        continue
      }
      // After a failure nothing else is changed, but reads still run so a briefing reports the apps that work.
      if (failed && step.risk !== 'read') {
        step.result = { status: 'skipped', summary: '앞 단계 실패로 실행하지 않음' }
        continue
      }
      const tool = tools.get(step.tool)
      try {
        if (!tool) throw new Error('허용되지 않은 도구입니다.')
        // Re-check right before running: the data may have changed since the plan was made.
        const checked = await tool.check(ctx, step.args)
        if (!checked.ok) throw new Error(checked.error)
        const out = await tool.run(ctx, checked.args)
        const verified = tool.verify ? await tool.verify(ctx, checked.args) : undefined
        step.result = { status: verified === false ? 'failed' : 'succeeded', summary: verified === false ? `${out.summary} 하지만 저장 확인에 실패했습니다.` : out.summary, ...(verified === undefined ? {} : { verified }) }
        if (verified === false) failed = true
      } catch (err) {
        step.result = { status: 'failed', summary: err instanceof Error ? err.message : '실행 중 오류가 발생했습니다.' }
        failed = true
      }
    }
    run.status = failed ? 'failed' : 'succeeded'
    run.executed_at = new Date().toISOString()
    run.report = report(run) + (via ? `\n승인 방식: ${via === 'voice' ? '음성' : '화면 버튼'}` : '')
    await runs.save(userId, run)
    return run
  }

  /** For a set_task_status step whose task doesn't exist yet: the earlier add_task step in this plan that creates it. */
  function dependsOnEarlier(steps: Step[], args: Args): { project: string; title: string } | null {
    if (!taskStatus(args.status)) return null
    const adds = steps.filter((x) => x.tool === 'add_task' && norm(String(x.args.project)) === norm(str(args.project, 60)))
    const pseudo = adds.map((x, i) => ({ id: `planned-${i}`, project_id: '', title: String(x.args.title), status: 'todo' as TaskStatus, created_at: '', updated_at: '' }))
    const m = matchTask(pseudo, str(args.task, 200))
    return 'task' in m ? { project: String(adds[0].args.project), title: m.task.title } : null
  }

  /** Plans a command. Read-only plans run right away; plans that change data wait for approval. */
  async function plan(userId: string, command: string, selected: string, recent: string[] = []): Promise<{ kind: 'none' } | { kind: 'run'; run: Run }> {
    const ctx = ctxFor(userId)
    const tools = toolsFor(userId)
    const projects = store ? await store.listProjects(userId) : []
    const current = selected ? findProject(projects, selected) : mentionedProject(projects, command)
    const tasks = current && store ? await store.listTasks(userId, current.id) : []
    const base = { command, intent: 'action', goal: '', needs_approval: false, report: '', executed_at: null }
    const calDelete = CAL_DELETE.test(command)
    if (calDelete && !tools.planner.some((t) => t.name === 'google-calendar.delete_event')) {
      const cal = connectors?.get(userId, 'google-calendar')
      const why =
        cal?.state === 'connected'
          ? "Google Calendar '발송·삭제' 권한이 꺼져 있습니다. 상단 '앱' 버튼에서 삭제 권한을 켜고 다시 연결하세요."
          : "Google Calendar가 연결되어 있지 않습니다. 상단 '앱' 버튼에서 Google Calendar를 연결하세요."
      const run = await runs.create(userId, { ...base, intent: 'unsupported', status: 'rejected', steps: [], report: `일정을 삭제할 수 없습니다. ${why}` })
      return { kind: 'run', run }
    }
    // Deleting/sending/uploading is planned only with a named, connected app's dangerous tool (screen-button approval);
    // everything else that matches BLOCKED stays refused.
    const named = connectors ? connectors.select(userId, command).filter((s) => connectorModes.includes(s.mode)) : []
    const appDanger = named.some((s) => tools.planner.some((t) => t.risk === 'dangerous' && t.name.startsWith(`${s.id}.`)))
    if (BLOCKED.test(command) && !calDelete && !appDanger) {
      const hint = named[0] ? ` ${named[0].name}에서 하려면 상단 '앱' 버튼에서 연결하고 '발송·삭제' 권한을 켜세요.` : ''
      const run = await runs.create(userId, { ...base, intent: 'unsupported', status: 'rejected', steps: [], report: `이 작업은 JARVIS가 실행할 수 없습니다. 지금 실행할 수 있는 것은 프로젝트·작업 조회, 작업 등록, 작업 상태 변경과 연결된 앱의 기능(예: Gmail 조회·초안·승인 후 발송)입니다. (삭제, 외부 전송, 파일, 코드 실행, 기기 제어는 허용되지 않습니다.)${hint}` })
      return { kind: 'run', run }
    }
    if (MAIL_SEND.test(command) && !tools.planner.some((t) => t.name.endsWith('.send_mail'))) {
      const gmail = connectors?.get(userId, 'gmail')
      const why = gmail?.state === 'connected' ? "Gmail '발송' 권한이 꺼져 있습니다. 상단 '앱' 버튼에서 발송 권한을 켜고 다시 연결하세요." : "Gmail이 연결되어 있지 않습니다. 상단 '앱' 버튼에서 Gmail을 연결하세요."
      const run = await runs.create(userId, { ...base, intent: 'unsupported', status: 'rejected', steps: [], report: `메일을 보낼 수 없습니다. ${why}` })
      return { kind: 'run', run }
    }
    let raw: string
    try {
      raw = await generateJson(
      PLANNER_PROMPT,
      [
        `[오늘] ${seoulNow(opts.now?.() ?? new Date())}, Asia/Seoul`,
        `[도구]\n${tools.planner.map((t) => `- ${t.spec}`).join('\n') || '(없음)'}`,
        `[연결 안 된 앱] ${tools.off.join(', ') || '(없음)'}`,
        `[프로젝트] ${projects.map((p) => `${p.name}(${PROJECT_STATUS_KO[p.status] ?? p.status})`).join(', ') || '(없음)'}`,
        `[현재 프로젝트] ${current?.name ?? '(없음)'}`,
        `[작업] ${tasks.map((t) => `${t.title}(${TASK_STATUS_KO[t.status]})`).join(' / ') || '(없음)'}`,
        `[최근 대화]\n${recent.length ? recent.map((x) => `- ${x}`).join('\n') : '(없음)'}`,
        `[명령] ${command}`,
      ].join('\n'),
    )
    } catch (err) {
      // Planner AI failed (both Groq and Gemini): tell the user and keep a record instead of falling back to chat.
      const run = await runs.create(userId, { ...base, status: 'failed', steps: [], report: `계획 AI 오류로 실행하지 않았습니다: ${describe(err)}` })
      return { kind: 'run', run }
    }
    const p = parsePlan(raw)
    // A plan with valid allowlisted steps is a task even if the AI labelled it otherwise.
    const allowed = new Map(tools.planner.map((t) => [t.name, t]))
    if (p.intent !== 'action' && p.steps.length && p.steps.every((s) => allowed.has(s.tool))) p.intent = 'action'
    if (p.intent === 'clarify') {
      const run = await runs.create(userId, { ...base, intent: 'clarify', goal: p.goal, status: 'rejected', steps: [], report: `확인이 필요합니다: ${p.message || '어떤 작업인지 정확히 말씀해 주세요.'}` })
      return { kind: 'run', run }
    }
    if (p.intent === 'none' || (p.intent !== 'unsupported' && !p.steps.length)) return { kind: 'none' }
    if (p.intent === 'unsupported') {
      const run = await runs.create(userId, { ...base, intent: 'unsupported', goal: p.goal, status: 'rejected', steps: [], report: `실행할 수 없는 작업입니다. ${p.message}`.trim() })
      return { kind: 'run', run }
    }
    const steps: Step[] = []
    const errors: string[] = []
    const failedReads: Step[] = []
    for (const s of p.steps.slice(0, MAX_STEPS)) {
      // An app capability that exists but isn't usable goes through its check, which says why (not connected / permission off).
      const tool = allowed.get(s.tool) ?? (s.tool.includes('.') ? tools.all.get(s.tool) : undefined)
      if (!tool) {
        errors.push(`허용되지 않은 도구: ${s.tool || '(없음)'}`)
        continue
      }
      // A plan without a project uses the selected/mentioned one (project tools only).
      const projectTool = TOOL_MAP.has(tool.name) && tool.name !== 'list_projects'
      const args = { ...s.args, ...(projectTool && !str(s.args.project, 60) && current ? { project: current.name } : {}) }
      const c = await tool.check(ctx, args)
      // A status change for a task that an earlier step of this plan creates is checked again right before it runs.
      const earlier = tool.name === 'set_task_status' && !c.ok ? dependsOnEarlier(steps, { ...s.args, project: args.project }) : null
      if (earlier) steps.push({ tool: tool.name, label: tool.label, risk: tool.risk, args: { project: earlier.project, task: earlier.title, status: s.args.status }, description: `'${earlier.project}'의 '${earlier.title}' 상태 변경: → ${TASK_STATUS_KO[taskStatus(s.args.status) ?? 'todo']} (앞 단계에서 등록한 뒤)`, result: { status: 'pending' } })
      else if (!c.ok) {
        errors.push(`${tool.label}: ${c.error}`)
        if (tool.risk === 'read') failedReads.push({ tool: tool.name, label: tool.label, risk: tool.risk, args, description: tool.label, result: { status: 'failed', summary: c.error } })
      } else steps.push({ tool: tool.name, label: tool.label, risk: tool.risk, args: c.args, description: c.description, ...(c.note ? { note: c.note } : {}), result: { status: 'pending' } })
    }
    // Same step twice in one plan runs once.
    const unique = steps.filter((s, i) => steps.findIndex((x) => x.tool === s.tool && JSON.stringify(x.args) === JSON.stringify(s.args)) === i)
    // Read-only plan (a briefing) where only some reads failed their check: run the rest and report the failures.
    const readOnly = steps.every((x) => x.risk === 'read')
    if (errors.length && readOnly && unique.length && failedReads.length === errors.length) {
      const run = await runs.create(userId, { ...base, goal: p.goal, status: 'running', needs_approval: false, steps: [...unique, ...failedReads] })
      return { kind: 'run', run: await execute(userId, run) }
    }
    if (errors.length) {
      const run = await runs.create(userId, { ...base, goal: p.goal, status: 'rejected', steps: unique, report: `실행하지 않았습니다.\n${errors.map((e) => `✗ ${e}`).join('\n')}` })
      return { kind: 'run', run }
    }
    const needsApproval = unique.some((s) => s.risk !== 'read')
    const run = await runs.create(userId, { ...base, goal: p.goal, status: needsApproval ? 'pending' : 'running', needs_approval: needsApproval, steps: unique })
    if (needsApproval) {
      run.report = '아래 작업을 실행할까요? 실행을 누르기 전에는 아무것도 바뀌지 않습니다.'
      await runs.save(userId, run)
      return { kind: 'run', run }
    }
    return { kind: 'run', run: await execute(userId, run) }
  }

  async function approve(userId: string, id: string, via: 'button' | 'voice' = 'button'): Promise<{ run?: Run; error?: string; status: number }> {
    const existing = await runs.get(userId, id)
    if (!existing) return { status: 404, error: '실행 계획을 찾을 수 없습니다.' }
    if (via === 'voice' && existing.status === 'pending') {
      // Voice approval: ordinary tasks only, and only within a minute. The button still works afterwards.
      if (existing.steps.some((s) => s.risk === 'dangerous')) return { status: 403, error: '위험한 작업은 화면의 실행 버튼으로만 승인할 수 있습니다.', run: existing }
      if (Date.now() - Date.parse(existing.created_at) > VOICE_APPROVAL_MS) return { status: 409, error: '음성 승인 시간(1분)이 지났습니다. 화면의 실행 버튼을 눌러 주세요.', run: existing }
    }
    if (existing.status === 'pending' && Date.now() - Date.parse(existing.created_at) > PENDING_TTL_MS) {
      const expired = await runs.transition(userId, id, 'pending', 'expired')
      if (expired) {
        expired.report = '승인 시간이 지나 실행하지 않았습니다. 다시 요청해 주세요.'
        await runs.save(userId, expired)
      }
      return { status: 409, error: '승인 시간(10분)이 지나 실행하지 않았습니다. 다시 요청해 주세요.' }
    }
    const claimed = await runs.transition(userId, id, 'pending', 'running') // only one request can win
    if (!claimed) return { status: 409, error: '이미 실행했거나 취소된 작업입니다. (중복 실행 방지)', run: existing }
    return { status: 200, run: await execute(userId, claimed, via) }
  }

  async function cancel(userId: string, id: string) {
    const run = await runs.transition(userId, id, 'pending', 'cancelled')
    if (!run) return null
    run.report = '취소했습니다. 아무것도 바뀌지 않았습니다.'
    await runs.save(userId, run)
    return run
  }

  const router = Router()
  const handle = (fn: (req: Request, res: Response, userId: string) => Promise<unknown>) => async (req: Request, res: Response) => {
    // Project tools need Supabase; app tools (Gmail...) work without it.
    if (!store && !connectors && !opts.extraTools?.length) {
      res.status(503).json({ error: '작업 실행에는 Supabase 설정이 필요합니다 (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).' })
      return
    }
    try {
      const body = await fn(req, res, res.locals.userId)
      if (!res.headersSent) res.json(body)
    } catch (err) {
      console.error('[actions]', err)
      if (!res.headersSent) res.status(500).json({ error: '작업 처리 중 오류가 발생했습니다.' })
    }
  }
  const explain = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    if (/permission denied/i.test(msg)) return 'Supabase 권한 오류입니다 (002/003/004 SQL의 grant 확인).'
    if (/does not exist|PGRST205|schema cache/i.test(msg)) return 'Supabase 테이블이 없습니다 (003_projects.sql 실행 필요).'
    if (/fetch failed|ENOTFOUND|ECONN|network/i.test(msg)) return 'Supabase에 연결할 수 없습니다.'
    return describe(err)
  }
  const isId = (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)

  router.post(
    '/actions/plan',
    handle(async (req, res, userId) => {
      const command = str(req.body?.command, 500)
      if (!command) return void res.status(400).json({ error: '명령이 없습니다.' })
      try {
        const recent = (Array.isArray(req.body?.recent) ? req.body.recent : []).slice(-3).map((x: unknown) => str(x, 300)).filter(Boolean)
        const out = await plan(userId, command, str(req.body?.project, 60), recent)
        return { ...out, persistent: runs.persistent }
      } catch (err) {
        console.error('[actions] plan', err)
        const report = `작업 실행 엔진 오류로 실행하지 않았습니다: ${explain(err)}`
        const run = await runs
          .create(userId, { command, intent: 'action', goal: '', status: 'failed', needs_approval: false, steps: [], report, executed_at: null })
          .catch(() => null) // the database itself may be what failed
        if (run) return { kind: 'run', run, persistent: runs.persistent }
        return void res.status(500).json({ error: report })
      }
    }),
  )
  router.post(
    '/actions/:id/approve',
    handle(async (req, res, userId) => {
      if (!isId(req.params.id)) return void res.status(400).json({ error: '잘못된 요청입니다.' })
      const out = await approve(userId, String(req.params.id), req.body?.via === 'voice' ? 'voice' : 'button')
      if (out.error) return void res.status(out.status).json({ error: out.error, run: out.run })
      return { run: out.run }
    }),
  )
  router.post(
    '/actions/:id/cancel',
    handle(async (req, res, userId) => {
      if (!isId(req.params.id)) return void res.status(400).json({ error: '잘못된 요청입니다.' })
      const run = await cancel(userId, String(req.params.id))
      if (!run) return void res.status(409).json({ error: '이미 실행했거나 취소된 작업입니다.' })
      return { run }
    }),
  )
  router.get(
    '/actions',
    handle(async (_req, _res, userId) => ({ runs: await runs.list(userId, 30), persistent: runs.persistent })),
  )

  return { enabled: Boolean(store || connectors), plan, approve, cancel, router, runs }
}
