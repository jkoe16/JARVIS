import { useCallback, useEffect, useState } from 'react'
import type { Message } from './lib/chat'
import { RUN_STATUS_KO, actionsApi, type ActionRun } from './lib/actions'
import { MEMORY_TYPES, memoryApi, type Conversation, type Memory, type MemoryType, type MessageHit } from './lib/memory'

type Props = {
  open: boolean
  onClose: () => void
  project: string
  onProjectChange: (p: string) => void
  onOpenConversation: (id: string, project: string, messages: Message[]) => void
}

const input =
  'w-full rounded-lg border border-cyan-400/20 bg-navy-900 px-3 py-2 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-cyan-300/60'
const chip = 'shrink-0 whitespace-nowrap rounded-md border border-cyan-400/20 px-2 py-1 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10'

export default function MemoryPanel({ open, onClose, project, onProjectChange, onOpenConversation }: Props) {
  const [tab, setTab] = useState<'memories' | 'history' | 'actions'>('memories')
  const [runs, setRuns] = useState<ActionRun[]>([])
  const [memories, setMemories] = useState<Memory[]>([])
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [hits, setHits] = useState<MessageHit[] | null>(null)
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null)
  const [draft, setDraft] = useState({ content: '', type: 'fact' as MemoryType })
  const [projectDraft, setProjectDraft] = useState(project)

  const run = useCallback(async (fn: () => Promise<void>) => {
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : '오류가 발생했습니다.')
    }
  }, [])

  const load = useCallback(
    () =>
      run(async () => {
        if (tab === 'actions') {
          const r = await actionsApi.list()
          setRuns(r.runs)
          setNotice(r.persistent ? null : '실행 기록이 서버 메모리에만 있어 재시작하면 사라집니다. Supabase에서 004_actions.sql을 실행하면 계속 보관됩니다.')
          return
        }
        const status = await memoryApi.status()
        setNotice(status.quotaExceeded ? 'Supabase 무료 사용량을 초과했습니다. 새 기억이 저장되지 않을 수 있습니다.' : null)
        if (!status.configured) throw new Error(status.lastError || 'Supabase가 아직 연결되지 않았습니다. Render 환경변수를 설정하세요.')
        if (tab === 'memories') setMemories(await memoryApi.list(project, query.trim()))
        else if (query.trim()) setHits(await memoryApi.searchMessages(query.trim()))
        else {
          setHits(null)
          setConversations(await memoryApi.conversations(project || undefined))
        }
      }),
    [run, tab, project, query],
  )

  useEffect(() => {
    if (open) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, project])

  useEffect(() => setProjectDraft(project), [project])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-30 flex justify-end" role="dialog" aria-label="기억 관리">
      <button className="absolute inset-0 bg-navy-950/70 backdrop-blur-sm" onClick={onClose} aria-label="닫기" />
      <aside className="relative flex h-full w-full max-w-md flex-col border-l border-cyan-400/15 bg-navy-950/95 pt-[env(safe-area-inset-top)] shadow-2xl shadow-cyan-950">
        <div className="flex items-center justify-between border-b border-cyan-400/10 px-4 py-3">
          <h2 className="text-sm font-semibold tracking-[0.2em] text-cyan-200">MEMORY</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white" aria-label="닫기">
            ✕
          </button>
        </div>

        <div className="space-y-3 border-b border-cyan-400/10 px-4 py-3">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              onProjectChange(projectDraft.trim())
            }}
          >
            <input value={projectDraft} onChange={(e) => setProjectDraft(e.target.value)} placeholder="프로젝트 (비우면 전체)" maxLength={60} className={input} />
            <button className={chip}>적용</button>
          </form>
          <div className="flex gap-1 rounded-lg bg-navy-900 p-1 text-sm">
            {(['memories', 'history', 'actions'] as const).map((t) => (
              <button
                key={t}
                onClick={() => {
                  setTab(t)
                  setQuery('')
                  setHits(null)
                }}
                className={`flex-1 rounded-md py-1.5 transition ${tab === t ? 'bg-cyan-500/20 text-cyan-100' : 'text-slate-400 hover:text-slate-200'}`}
              >
                {t === 'memories' ? '기억' : t === 'history' ? '대화 기록' : '실행 기록'}
              </button>
            ))}
          </div>
          <form
            className={`flex gap-2 ${tab === 'actions' ? 'hidden' : ''}`}
            onSubmit={(e) => {
              e.preventDefault()
              void load()
            }}
          >
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={tab === 'memories' ? '기억 검색' : '대화 내용 검색'} className={input} />
            <button className={chip}>검색</button>
          </form>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {notice && <p className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">{notice}</p>}
          {error && <p className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}

          {tab === 'memories' && (
            <>
              <form
                className="space-y-2 rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!draft.content.trim()) return
                  void run(async () => {
                    await memoryApi.add({ content: draft.content.trim(), type: draft.type, project, importance: 4 })
                    setDraft({ content: '', type: draft.type })
                    await load()
                  })
                }}
              >
                <textarea
                  value={draft.content}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  placeholder="직접 기억 추가 (예: 나는 아침 회의를 선호한다)"
                  maxLength={500}
                  rows={2}
                  className={`${input} resize-none`}
                />
                <div className="flex gap-2">
                  <select value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as MemoryType })} className={`${input} w-auto`}>
                    {Object.entries(MEMORY_TYPES).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <button className="shrink-0 whitespace-nowrap rounded-lg bg-gradient-to-r from-cyan-400 to-sky-500 px-5 text-sm font-semibold text-navy-950">추가</button>
                </div>
              </form>

              {memories.length === 0 && !error && <p className="py-6 text-center text-sm text-slate-500">저장된 기억이 없습니다.</p>}
              {memories.map((m) => (
                <div key={m.id} className="rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3">
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-cyan-200">{MEMORY_TYPES[m.type] ?? m.type}</span>
                    {m.project && <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-200">{m.project}</span>}
                    <span className="text-amber-300/80">{'★'.repeat(m.importance)}</span>
                    {m.source === 'auto' && <span className="text-slate-500">자동</span>}
                  </div>
                  {editing?.id === m.id ? (
                    <form
                      className="space-y-2"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void run(async () => {
                          await memoryApi.update(m.id, { content: editing.content })
                          setEditing(null)
                          await load()
                        })
                      }}
                    >
                      <textarea value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} maxLength={500} rows={2} className={`${input} resize-none`} />
                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setEditing(null)} className={chip}>
                          취소
                        </button>
                        <button className={chip}>저장</button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm leading-relaxed text-slate-200">{m.content}</p>
                      <div className="flex shrink-0 gap-1">
                        <button onClick={() => setEditing({ id: m.id, content: m.content })} className={chip}>
                          수정
                        </button>
                        <button
                          onClick={() => void run(async () => {
                            await memoryApi.remove(m.id)
                            await load()
                          })}
                          className={`${chip} border-rose-400/30 text-rose-200 hover:bg-rose-500/10`}
                        >
                          삭제
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </>
          )}

          {tab === 'actions' && (
            <>
              {runs.map((r) => (
                <div key={r.id} className="rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3" data-run-status={r.status}>
                  <div className="flex items-center gap-2 text-xs text-slate-500">
                    <span className="rounded bg-cyan-500/10 px-1.5 py-px text-cyan-200">{RUN_STATUS_KO[r.status]}</span>
                    {new Date(r.created_at).toLocaleString()}
                  </div>
                  <p className="mt-1 text-sm text-slate-200">{r.command}</p>
                  {r.report && <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-xs text-slate-400">{r.report}</p>}
                </div>
              ))}
              {runs.length === 0 && !error && <p className="py-6 text-center text-sm text-slate-500">실행 기록이 없습니다.</p>}
            </>
          )}

          {tab === 'history' && (
            <>
              {hits !== null
                ? hits.map((h, i) => (
                    <button
                      key={i}
                      onClick={() => void run(async () => onOpenConversation(h.conversation_id, project, await memoryApi.messages(h.conversation_id)))}
                      className="block w-full rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3 text-left hover:border-cyan-300/40"
                    >
                      <p className="text-xs text-slate-500">{h.title || '제목 없음'} · {new Date(h.created_at).toLocaleDateString()}</p>
                      <p className="mt-1 line-clamp-2 text-sm text-slate-200">{h.content}</p>
                    </button>
                  ))
                : conversations.map((c) => (
                    <div key={c.id} className="flex items-center gap-2 rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3">
                      <button
                        onClick={() => void run(async () => onOpenConversation(c.id, c.project, await memoryApi.messages(c.id)))}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="truncate text-sm text-slate-200">{c.title || '제목 없음'}</p>
                        <p className="text-xs text-slate-500">
                          {c.project && `${c.project} · `}
                          {new Date(c.updated_at).toLocaleString()}
                        </p>
                      </button>
                      <button
                        onClick={() => void run(async () => {
                          await memoryApi.removeConversation(c.id)
                          await load()
                        })}
                        className={`${chip} border-rose-400/30 text-rose-200 hover:bg-rose-500/10`}
                      >
                        삭제
                      </button>
                    </div>
                  ))}
              {hits === null && conversations.length === 0 && !error && <p className="py-6 text-center text-sm text-slate-500">대화 기록이 없습니다.</p>}
              {hits?.length === 0 && <p className="py-6 text-center text-sm text-slate-500">검색 결과가 없습니다.</p>}
              <button
                onClick={() => {
                  if (!window.confirm('90일 넘게 사용하지 않은 대화를 삭제할까요? (기억은 유지됩니다)')) return
                  void run(async () => {
                    const r = await memoryApi.cleanup(90)
                    setNotice(`오래된 대화 ${r.deleted}개를 정리했습니다.`)
                    await load()
                  })
                }}
                className={`${chip} mt-2 w-full py-2`}
              >
                90일 지난 대화 정리
              </button>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
