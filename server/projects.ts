import type { SupabaseClient } from '@supabase/supabase-js'

export type ProjectStatus = 'active' | 'on_hold' | 'done'
export type TaskStatus = 'todo' | 'doing' | 'done' | 'on_hold'
export type Project = { id: string; name: string; status: ProjectStatus; summary: string; last_work: string; last_activity_at: string }
export type Task = { id: string; project_id: string; title: string; status: TaskStatus; created_at: string; updated_at: string }
export type Decision = { id: string; project_id: string; decision: string; status: 'active' | 'superseded'; superseded_by: string | null; decided_at: string }

/** Storage for projects. Every call is scoped to userId. */
export interface ProjectStore {
  listProjects(userId: string): Promise<Project[]>
  createProject(userId: string, name: string): Promise<Project>
  updateProject(userId: string, id: string, patch: Partial<Pick<Project, 'status' | 'summary' | 'last_work'>> & { touch?: boolean }): Promise<void>
  listTasks(userId: string, projectId: string): Promise<Task[]>
  addTask(userId: string, projectId: string, title: string, status: TaskStatus): Promise<void>
  setTaskStatus(userId: string, id: string, status: TaskStatus): Promise<void>
  listDecisions(userId: string, projectId: string): Promise<Decision[]>
  addDecision(userId: string, projectId: string, decision: string): Promise<Decision>
  supersedeDecision(userId: string, id: string, by: string): Promise<void>
}

type DbResult<T> = { data: T; error: { message: string; code?: string } | null }
function check<T>(r: DbResult<T>): T {
  if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code })
  return r.data
}

export function supabaseProjectStore(db: SupabaseClient): ProjectStore {
  return {
    async listProjects(userId) {
      return (check(await db.from('projects').select('id, name, status, summary, last_work, last_activity_at').eq('user_id', userId).order('last_activity_at', { ascending: false }).limit(100)) ?? []) as Project[]
    },
    async createProject(userId, name) {
      return check(await db.from('projects').insert({ user_id: userId, name }).select('id, name, status, summary, last_work, last_activity_at').single()) as Project
    },
    async updateProject(userId, id, { touch, ...patch }) {
      check(await db.from('projects').update({ ...patch, ...(touch ? { last_activity_at: new Date().toISOString() } : {}) }).eq('id', id).eq('user_id', userId))
    },
    async listTasks(userId, projectId) {
      return (check(await db.from('project_tasks').select('id, project_id, title, status, created_at, updated_at').eq('user_id', userId).eq('project_id', projectId).order('created_at').limit(200)) ?? []) as Task[]
    },
    async addTask(userId, projectId, title, status) {
      check(await db.from('project_tasks').insert({ user_id: userId, project_id: projectId, title, status }))
    },
    async setTaskStatus(userId, id, status) {
      check(await db.from('project_tasks').update({ status }).eq('id', id).eq('user_id', userId))
    },
    async listDecisions(userId, projectId) {
      return (check(await db.from('project_decisions').select('id, project_id, decision, status, superseded_by, decided_at').eq('user_id', userId).eq('project_id', projectId).order('decided_at', { ascending: false }).limit(100)) ?? []) as Decision[]
    },
    async addDecision(userId, projectId, decision) {
      return check(await db.from('project_decisions').insert({ user_id: userId, project_id: projectId, decision }).select('id, project_id, decision, status, superseded_by, decided_at').single()) as Decision
    },
    async supersedeDecision(userId, id, by) {
      check(await db.from('project_decisions').update({ status: 'superseded', superseded_by: by }).eq('id', id).eq('user_id', userId).eq('status', 'active'))
    },
  }
}

const PROJECT_STATUS_KO: Record<ProjectStatus, string> = { active: '진행 중', on_hold: '보류', done: '완료' }
const TASK_STATUS_KO: Record<TaskStatus, string> = { todo: '할 일', doing: '진행 중', done: '완료', on_hold: '보류' }
const PROJECT_STATUSES = ['active', 'on_hold', 'done']
const TASK_STATUSES = ['todo', 'doing', 'done', 'on_hold']

const norm = (s: string) => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '')
function bigramSim(a: string, b: string) {
  const g = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)))
  const x = g(norm(a))
  const y = g(norm(b))
  if (!x.size || !y.size) return norm(a) === norm(b) ? 1 : 0
  let n = 0
  for (const v of x) if (y.has(v)) n++
  return (2 * n) / (x.size + y.size)
}

/** Existing project with the same or nearly the same name (e.g. "Pixel Quest" = "PixelQuest"). */
export function findProject(projects: Project[], name: string): Project | undefined {
  const n = norm(name)
  if (!n) return undefined
  return projects.find((p) => norm(p.name) === n) ?? projects.find((p) => bigramSim(p.name, name) >= 0.8)
}

/** Projects whose name appears in the text. */
export function mentionedProject(projects: Project[], text: string): Project | undefined {
  const t = norm(text)
  return projects.filter((p) => norm(p.name).length >= 2 && t.includes(norm(p.name))).sort((a, b) => b.name.length - a.name.length)[0]
}

/** Deterministic next-task candidate: work in progress first, then the oldest open task. */
export function nextTask(tasks: Task[]): Task | undefined {
  return tasks.find((t) => t.status === 'doing') ?? tasks.find((t) => t.status === 'todo')
}

export const PROJECT_EXTRACT_RULES = `
추가로 프로젝트 관리 정보를 같은 JSON에 넣는다 (해당 없으면 생략):
- "project": 이 대화가 다루는 프로젝트. {"name": "프로젝트 이름", "status": "active|on_hold|done" (사용자가 상태를 말했을 때만), "last_work": "이번에 한 일 한 줄", "summary": "프로젝트 한 줄 설명 (처음일 때만)"}
  · [기존 프로젝트] 목록에 있는 프로젝트면 그 이름을 그대로 쓴다. 프로젝트 이야기가 아니면 "project"를 생략한다.
- "tasks": [{"op": "add", "title": "할 일", "status": "todo|doing|on_hold"}, {"op": "status", "id": "기존 작업 id", "status": "todo|doing|done|on_hold"}]
  · 사용자가 하겠다고/해야 한다고 말한 작업만 add. 완료·보류·시작은 사용자가 말했을 때만 status 변경.
- "decisions": [{"decision": "확정된 결정 한 줄", "replaces": "바뀐 기존 결정 id 또는 null"}]
  · 사용자가 확정한 결정만 ("~하기로 했어", "확정", "그걸로 가자"). 제안·고민 중인 것은 넣지 않는다.
  · 기존 결정을 바꾸면 replaces에 그 결정 id를 넣는다 (기존 결정은 이력으로 보존된다).`

type Extracted = {
  project?: { name?: unknown; status?: unknown; last_work?: unknown; summary?: unknown }
  tasks?: { op?: unknown; title?: unknown; id?: unknown; status?: unknown }[]
  decisions?: { decision?: unknown; replaces?: unknown }[]
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export function createProjects(store: ProjectStore | null) {
  /** Project for this turn: the selected one, else one named in the text. */
  async function resolve(userId: string, selected: string, text: string) {
    if (!store) return { projects: [] as Project[], current: undefined as Project | undefined }
    const projects = await store.listProjects(userId)
    const current = selected ? findProject(projects, selected) : mentionedProject(projects, text)
    return { projects, current }
  }

  /** Extra prompt text for the memory extraction call (existing projects, open tasks, active decisions with ids). */
  async function extractionContext(userId: string, selected: string, text: string) {
    if (!store) return { text: '', taskIds: new Set<string>(), decisionIds: new Set<string>() }
    const { projects, current } = await resolve(userId, selected, text)
    const lines = [`[기존 프로젝트] ${projects.map((p) => p.name).join(', ') || '(없음)'}`]
    let tasks: Task[] = []
    let decisions: Decision[] = []
    if (current) {
      ;[tasks, decisions] = await Promise.all([store.listTasks(userId, current.id), store.listDecisions(userId, current.id)])
      tasks = tasks.filter((t) => t.status !== 'done')
      decisions = decisions.filter((d) => d.status === 'active')
      lines.push(`[현재 프로젝트] ${current.name}`)
      lines.push(`[열린 작업] ${tasks.map((t) => `id=${t.id} (${t.status}) ${t.title}`).join(' / ') || '(없음)'}`)
      lines.push(`[현재 결정] ${decisions.map((d) => `id=${d.id} ${d.decision}`).join(' / ') || '(없음)'}`)
    }
    return { text: lines.join('\n'), taskIds: new Set(tasks.map((t) => t.id)), decisionIds: new Set(decisions.map((d) => d.id)) }
  }

  /** Applies project info from the extraction JSON. Ids must come from this user's lists. */
  async function apply(userId: string, selected: string, raw: string, allowed: { taskIds: Set<string>; decisionIds: Set<string> }) {
    if (!store) return
    let data: Extracted
    try {
      data = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '{}')
    } catch {
      return
    }
    const name = selected || str(data.project?.name, 60)
    if (!name) return
    const projects = await store.listProjects(userId)
    let project = findProject(projects, name)
    if (!project) {
      try {
        project = await store.createProject(userId, name)
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err
        project = findProject(await store.listProjects(userId), name)
        if (!project) return
      }
    }
    const status = str(data.project?.status, 10)
    const lastWork = str(data.project?.last_work, 300)
    const summary = str(data.project?.summary, 500)
    await store.updateProject(userId, project.id, {
      touch: true,
      ...(PROJECT_STATUSES.includes(status) ? { status: status as ProjectStatus } : {}),
      ...(lastWork ? { last_work: lastWork } : {}),
      ...(summary && !project.summary ? { summary } : {}),
    })

    const existingTasks = await store.listTasks(userId, project.id)
    for (const t of (Array.isArray(data.tasks) ? data.tasks : []).slice(0, 10)) {
      const st = str(t.status, 10)
      if (!TASK_STATUSES.includes(st) && t.op !== 'add') continue
      if (t.op === 'status' && typeof t.id === 'string' && (allowed.taskIds.has(t.id) || existingTasks.some((x) => x.id === t.id))) {
        await store.setTaskStatus(userId, t.id, st as TaskStatus)
      } else if (t.op === 'add') {
        const title = str(t.title, 200)
        if (!title) continue
        const dup = existingTasks.find((x) => norm(x.title) === norm(title) || bigramSim(x.title, title) >= 0.85)
        if (dup) {
          if (TASK_STATUSES.includes(st) && st !== 'todo' && dup.status !== st) await store.setTaskStatus(userId, dup.id, st as TaskStatus)
          continue
        }
        await store.addTask(userId, project.id, title, (TASK_STATUSES.includes(st) ? st : 'todo') as TaskStatus).catch((err) => {
          if ((err as { code?: string }).code !== '23505') throw err
        })
      }
    }

    const decisions = await store.listDecisions(userId, project.id)
    for (const d of (Array.isArray(data.decisions) ? data.decisions : []).slice(0, 5)) {
      const text = str(d.decision, 300)
      if (!text) continue
      if (decisions.some((x) => x.status === 'active' && (norm(x.decision) === norm(text) || bigramSim(x.decision, text) >= 0.9))) continue
      const created = await store.addDecision(userId, project.id, text)
      const replaces = typeof d.replaces === 'string' ? d.replaces : ''
      if (replaces && (allowed.decisionIds.has(replaces) || decisions.some((x) => x.id === replaces)))
        await store.supersedeDecision(userId, replaces, created.id)
    }
  }

  /** Project status section for the AI request: status, last work, open tasks, decisions, next-task candidate. */
  async function contextBlock(userId: string, selected: string, query: string): Promise<string[]> {
    if (!store) return []
    const { current } = await resolve(userId, selected, query)
    if (!current) return []
    const [tasks, decisions] = await Promise.all([store.listTasks(userId, current.id), store.listDecisions(userId, current.id)])
    const open = tasks.filter((t) => t.status !== 'done')
    const done = tasks.filter((t) => t.status === 'done').slice(-3)
    const active = decisions.filter((d) => d.status === 'active').slice(0, 5)
    const past = decisions.filter((d) => d.status === 'superseded').slice(0, 3)
    const byId = new Map(decisions.map((d) => [d.id, d]))
    const next = nextTask(open)
    const lines = [
      `프로젝트: ${current.name} (상태: ${PROJECT_STATUS_KO[current.status]}, 마지막 활동 ${String(current.last_activity_at).slice(0, 10)})`,
      ...(current.summary ? [`설명: ${current.summary}`] : []),
      ...(current.last_work ? [`마지막 작업: ${current.last_work}`] : []),
      `남은 작업: ${open.length ? open.map((t) => `[${TASK_STATUS_KO[t.status]}] ${t.title}`).join(' / ') : '없음'}`,
      ...(done.length ? [`최근 완료: ${done.map((t) => t.title).join(' / ')}`] : []),
      `현재 결정: ${active.length ? active.map((d) => d.decision).join(' / ') : '없음'}`,
      ...past.map((d) => `과거 결정(변경됨, ${String(d.decided_at).slice(0, 10)}): ${d.decision}${d.superseded_by && byId.get(d.superseded_by) ? ` → ${byId.get(d.superseded_by)!.decision}` : ''}`),
      `다음 작업 추천 후보: ${next ? `${next.title} (${TASK_STATUS_KO[next.status]})` : current.status === 'done' ? '완료된 프로젝트' : '남은 작업 없음, 다음 단계를 사용자와 상의'}`,
    ]
    return lines
  }

  return { enabled: Boolean(store), resolve, extractionContext, apply, contextBlock }
}
