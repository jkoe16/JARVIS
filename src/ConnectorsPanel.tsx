import { useCallback, useEffect, useState } from 'react'
import { SCOPE_KO, connectorsApi, saveScopes, savedScopes, type Connector, type Scope } from './lib/connectors'

const chip = 'shrink-0 whitespace-nowrap rounded-md border border-cyan-400/20 px-2.5 py-1 text-xs text-cyan-200 transition hover:border-cyan-300/50 hover:bg-cyan-400/10 disabled:opacity-40'
const STATE_KO: Record<Connector['state'], [string, string]> = {
  connected: ['연결됨', 'bg-teal-500/15 text-teal-200'],
  disconnected: ['연결 안 됨', 'bg-slate-500/15 text-slate-300'],
  error: ['오류', 'bg-rose-500/15 text-rose-200'],
  unavailable: ['사용 불가', 'bg-slate-500/15 text-slate-400'],
}

/** App connections: connect (Google login in a new tab), choose permissions, disconnect. */
export default function ConnectorsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [apps, setApps] = useState<Connector[]>([])
  const [google, setGoogle] = useState<{ configured: boolean; tokenStorage: string } | null>(null)
  const [openToPublic, setOpenToPublic] = useState(false)
  const [chosen, setChosen] = useState<Record<string, Scope[]>>({})
  const [waiting, setWaiting] = useState<string | null>(null) // app whose login tab is open
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([connectorsApi.list(), connectorsApi.status()])
      setApps(list.connectors)
      setGoogle(status.google)
      setOpenToPublic(Boolean(status.openToPublic))
      const saved = savedScopes()
      setChosen(Object.fromEntries(list.connectors.map((c) => [c.id, (c.state === 'connected' ? c.grantedScopes : (saved[c.id] ?? ['read'])) as Scope[]])))
    } catch (e) {
      setError(e instanceof Error ? e.message : '앱 목록을 불러오지 못했습니다.')
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setError(null)
    setNotice(null)
    void load()
  }, [open, load])

  async function connect(app: Connector, scopes: Scope[], openLogin = true) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await connectorsApi.connect(app.id, scopes)
      if (r.ok) {
        saveScopes(app.id, scopes)
        setWaiting(null)
        setNotice(`${app.name} 연결됨 (${scopes.map((s) => SCOPE_KO[s]).join(', ')})`)
      } else if (r.code === 'auth_required' && r.authUrl) {
        if (openLogin) {
          window.open(r.authUrl, '_blank', 'noopener')
          setWaiting(app.id)
        } else setError('아직 로그인이 확인되지 않았습니다. 새 탭에서 승인을 마쳤는지 확인하세요.')
      } else setError(r.error)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : '연결 중 오류가 발생했습니다.')
    } finally {
      setBusy(false)
    }
  }

  async function disconnect(app: Connector) {
    setBusy(true)
    try {
      await connectorsApi.disconnect(app.id)
      saveScopes(app.id, null)
      setNotice(`${app.name} 연결을 해제했습니다.`)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : '연결 해제 중 오류가 발생했습니다.')
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-30 flex justify-end" role="dialog" aria-label="앱 연결">
      <button className="absolute inset-0 bg-navy-950/70 backdrop-blur-sm" onClick={onClose} aria-label="닫기" />
      <aside className="relative flex h-full w-full max-w-md flex-col border-l border-cyan-400/15 bg-navy-950/95 pt-[env(safe-area-inset-top)] shadow-2xl shadow-cyan-950">
        <div className="flex items-center justify-between border-b border-cyan-400/10 px-4 py-3">
          <h2 className="text-sm font-semibold tracking-[0.2em] text-cyan-200">APPS</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white" aria-label="닫기">
            ✕
          </button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {notice && <p className="rounded-lg border border-teal-400/30 bg-teal-500/10 px-3 py-2 text-xs text-teal-100">{notice}</p>}
          {error && <p className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}
          {openToPublic && (
            <p className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              접근 잠금이 없습니다. 주소를 아는 누구나 기억과 대화를 볼 수 있습니다. 서버 환경변수 APP_ACCESS_TOKEN을 설정하세요. 그 전에는 Google 계정을 연결할 수 없습니다.
            </p>
          )}
          {google && !google.configured && (
            <p className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
              Google 연결 설정이 없습니다. 서버 환경변수 GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI를 등록하세요 (docs/connectors-google.md).
            </p>
          )}
          {google?.configured && google.tokenStorage === 'memory' && (
            <p className="text-[11px] text-slate-500">로그인 정보가 서버 메모리에만 저장됩니다. 서버가 재시작되면 다시 로그인해야 할 수 있습니다.</p>
          )}
          {apps.map((app) => {
            const scopes = [...new Set(app.capabilities.map((c) => c.scope))] as Scope[]
            const sel = chosen[app.id] ?? ['read']
            const [stateText, stateStyle] = STATE_KO[app.state]
            const changed = app.state === 'connected' && (sel.length !== app.grantedScopes.length || sel.some((s) => !app.grantedScopes.includes(s)))
            return (
              <section key={app.id} className="space-y-2 rounded-xl border border-cyan-400/10 bg-navy-900/60 p-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-medium text-slate-100">{app.name}</h3>
                  <span className={`rounded-md px-2 py-0.5 text-[11px] ${stateStyle}`}>{stateText}</span>
                </div>
                {app.description && <p className="text-xs text-slate-400">{app.description}</p>}
                <fieldset className="space-y-1">
                  <legend className="mb-1 text-[11px] text-slate-500">허용할 권한 (필요한 것만)</legend>
                  {scopes.map((s) => (
                    <label key={s} className="flex items-start gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-cyan-400"
                        checked={sel.includes(s)}
                        disabled={s === 'read'} // reading is the minimum every other permission builds on
                        onChange={(e) => setChosen((prev) => ({ ...prev, [app.id]: e.target.checked ? [...sel, s] : sel.filter((x) => x !== s) }))}
                      />
                      <span>
                        <span className={s === 'dangerous' ? 'text-rose-200' : ''}>{SCOPE_KO[s]}</span>
                        <span className="text-slate-500"> — {app.capabilities.filter((c) => c.scope === s).map((c) => c.label).join(', ')}</span>
                        {s === 'dangerous' && <span className="block text-[11px] text-rose-200/70">켜도 실행할 때마다 화면의 실행 버튼으로 승인해야 합니다.</span>}
                      </span>
                    </label>
                  ))}
                </fieldset>
                <div className="flex flex-wrap gap-2 pt-1">
                  {app.state !== 'connected' && (
                    <button disabled={busy} onClick={() => connect(app, sel)} className={chip}>
                      연결
                    </button>
                  )}
                  {changed && (
                    <button disabled={busy} onClick={() => connect(app, sel)} className={chip}>
                      권한 적용
                    </button>
                  )}
                  {waiting === app.id && (
                    <button disabled={busy} onClick={() => connect(app, sel, false)} className={`${chip} border-amber-300/40 text-amber-100`}>
                      로그인 완료 확인
                    </button>
                  )}
                  {app.state === 'connected' && (
                    <button disabled={busy} onClick={() => disconnect(app)} className={chip}>
                      연결 해제
                    </button>
                  )}
                </div>
                {waiting === app.id && <p className="text-[11px] text-amber-100/80">새 탭에서 Google 로그인과 권한 승인을 마친 뒤 "로그인 완료 확인"을 누르세요.</p>}
                {app.error && app.state !== 'connected' && <p className="text-[11px] text-rose-200/80">{app.error}</p>}
              </section>
            )
          })}
          {!apps.length && !error && <p className="text-sm text-slate-500">연결할 수 있는 앱이 없습니다.</p>}
          <p className="text-[11px] text-slate-500">연결 후 채팅이나 음성으로 "안 읽은 메일 확인해줘", "○○ 메일 읽어줘", "a@b.com에 ○○ 초안 써줘"처럼 말하세요.</p>
        </div>
      </aside>
    </div>
  )
}
