import { useState } from 'react'
import { RUN_STATUS_KO, type ActionRun } from './lib/actions'

const STATUS_STYLE: Record<ActionRun['status'], string> = {
  pending: 'bg-amber-500/15 text-amber-200',
  running: 'bg-sky-500/15 text-sky-200',
  succeeded: 'bg-teal-500/15 text-teal-200',
  failed: 'bg-rose-500/15 text-rose-200',
  cancelled: 'bg-slate-500/15 text-slate-300',
  expired: 'bg-slate-500/15 text-slate-300',
  rejected: 'bg-rose-500/15 text-rose-200',
}
const MARK = { pending: '·', succeeded: '✓', failed: '✗', skipped: '–' } as const

/** Plan → approval → result card for one task run. */
export default function ActionCard({ run, onApprove, onCancel }: { run: ActionRun; onApprove?: () => Promise<void>; onCancel?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const act = (fn?: () => Promise<void>) => async () => {
    if (busy || !fn) return
    setBusy(true) // one click = one request (no double execution from the UI)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }
  const head = run.status === 'pending' || run.status === 'rejected' ? run.report.split('\n')[0] : run.goal || run.command
  return (
    <div className="space-y-2" data-run-status={run.status}>
      <div className="flex items-center gap-2">
        <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] ${STATUS_STYLE[run.status]}`}>{RUN_STATUS_KO[run.status]}</span>
        <span className="min-w-0 text-sm text-slate-300">{head}</span>
      </div>
      {run.status === 'rejected' && run.report.split('\n').length > 1 && <p className="whitespace-pre-wrap text-sm text-rose-200">{run.report.split('\n').slice(1).join('\n')}</p>}
      {/* Failed before any step ran (e.g. the planning AI was busy): the report is the only place with the reason. */}
      {run.status === 'failed' && !run.steps.length && <p className="whitespace-pre-wrap text-sm text-rose-200">{run.report}</p>}
      {run.steps.length > 0 && (
        <ol className="space-y-1.5">
          {run.steps.map((s, i) => (
            <li key={i} className="rounded-lg border border-cyan-400/10 bg-navy-950/50 px-3 py-2 text-sm">
              <div className="flex items-start gap-2">
                <span className={s.result?.status === 'failed' ? 'text-rose-300' : s.result?.status === 'succeeded' ? 'text-teal-300' : 'text-slate-500'}>{MARK[s.result?.status ?? 'pending']}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-slate-200">
                    {s.description}
                    <span className={`ml-2 rounded px-1.5 py-px text-[10px] ${s.risk === 'read' ? 'bg-sky-500/15 text-sky-200' : s.risk === 'dangerous' ? 'bg-rose-500/20 text-rose-200' : 'bg-amber-500/15 text-amber-200'}`}>{s.risk === 'read' ? '조회' : s.risk === 'dangerous' ? '발송 · 버튼 승인' : '변경'}</span>
                  </p>
                  {s.note && run.status === 'pending' && <p className="text-xs text-amber-200/80">{s.note}</p>}
                  {s.result?.summary && <p className="mt-1 whitespace-pre-wrap text-slate-300">{s.result.summary}</p>}
                  {s.result?.status === 'succeeded' && s.risk !== 'read' && s.result.verified !== undefined && <p className="text-[11px] text-teal-300/80">{s.result.verified ? '저장 확인됨' : '저장 확인 실패'}</p>}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
      {run.status === 'pending' && (
        <div className="flex gap-2 pt-1">
          <button onClick={act(onApprove)} disabled={busy} className="rounded-lg bg-gradient-to-r from-cyan-400 to-sky-500 px-4 py-1.5 text-sm font-semibold text-navy-950 disabled:opacity-40">
            {busy ? '실행 중…' : '실행'}
          </button>
          <button onClick={act(onCancel)} disabled={busy} className="rounded-lg border border-cyan-400/25 px-4 py-1.5 text-sm text-cyan-200 hover:bg-cyan-400/10 disabled:opacity-40">
            취소
          </button>
        </div>
      )}
    </div>
  )
}
