import type { AppConnector, ConnectorContext } from '../types.js'
import { defineConnector, int, invalid, listSummary, str } from '../rest.js'
import { googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Tasks connector (official Tasks API v1, free). Default task list only; tasks are never deleted.
 *   read -> tasks.readonly, write -> tasks
 * These are the user's Google to-dos, separate from JARVIS project tasks.
 */
const LIST = 'https://tasks.googleapis.com/tasks/v1/lists/@default/tasks'
export const TASKS_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/tasks.readonly',
  write: 'https://www.googleapis.com/auth/tasks',
}
type Task = { id: string; title?: string; due?: string }
/** Google keeps only the date of `due` (always midnight UTC). */
const dueKo = (due?: string) => (due ? ` (${Number(due.slice(5, 7))}/${Number(due.slice(8, 10))}까지)` : '')

export function tasksConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, TASKS_SCOPES, fetchFn)
  const open = async (ctx: ConnectorContext, perm: string, max: number) =>
    ((await g.call<{ items?: Task[] }>(ctx, perm, `${LIST}?${new URLSearchParams({ showCompleted: 'false', maxResults: String(max) })}`)).items ?? []).filter((t) => t.title)
  return defineConnector({
    id: 'google-tasks',
    name: 'Google Tasks',
    category: 'google',
    platforms: ['web', 'android'],
    auth: 'oauth',
    keywords: ['구글태스크', '구글할일', 'googletasks'],
    description: 'Google Tasks 공식 API. 기본 목록의 할 일 조회, 추가, 완료. JARVIS 프로젝트 작업과는 별개입니다.',
    caps: 'list_tasks:r:할 일 조회 add_task:w:할 일 추가 complete_task:w:할 일 완료',
    args: {
      list_tasks: { max: '최대 개수 (1~50)' },
      add_task: { title: '할 일', due: '기한 (선택, YYYY-MM-DD)', notes: '메모 (선택)' },
      complete_task: { query: '완료할 할 일 이름 (정확히 1개일 때만)' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async list_tasks(ctx, args) {
        const items = await open(ctx, 'read', int(args.max, 20, 1, 50))
        return { ok: true, summary: listSummary('Google 할 일', items, (t) => `${t.title}${dueKo(t.due)}`), data: { items } }
      },
      async add_task(ctx, args) {
        const title = str(args.title, 500)
        const due = str(args.due, 10)
        const notes = str(args.notes, 2000)
        if (!title) return invalid('할 일 내용이 필요합니다.')
        if (due && (!/^\d{4}-\d{2}-\d{2}$/.test(due) || Number.isNaN(Date.parse(due)))) return invalid('기한은 YYYY-MM-DD 형식이어야 합니다.')
        await g.call(ctx, 'write', LIST, { method: 'POST', body: JSON.stringify({ title, ...(due ? { due: `${due}T00:00:00.000Z` } : {}), ...(notes ? { notes } : {}) }) })
        return { ok: true, summary: `Google 할 일 추가: ${title}${dueKo(due)}` }
      },
      async complete_task(ctx, args) {
        const query = str(args.query, 500)
        if (!query) return invalid('완료할 할 일 이름이 필요합니다.')
        const items = await open(ctx, 'write', 100)
        const exact = items.filter((t) => t.title === query)
        const hits = exact.length ? exact : items.filter((t) => t.title!.includes(query))
        if (!hits.length) return { ok: false, error: `'${query}' 할 일이 없습니다.`, code: 'not_found' }
        if (hits.length > 1) return invalid(`'${query}'에 맞는 할 일이 여러 개입니다 (${hits.slice(0, 5).map((t) => t.title).join(', ')}). 이름을 더 정확히 말해 주세요.`)
        await g.call(ctx, 'write', `${LIST}/${encodeURIComponent(hits[0].id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'completed' }) })
        return { ok: true, summary: `Google 할 일 완료: ${hits[0].title}` }
      },
    },
  })
}
