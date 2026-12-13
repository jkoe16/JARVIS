import type { AppConnector } from '../types.js'
import { defineConnector, invalid, str } from '../rest.js'
import { DRIVE_METADATA, findGoogleFile, googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Sheets connector (official Sheets API v4, free).
 *   read  -> spreadsheets.readonly (+ drive.metadata.readonly to find a sheet by name)
 *   write -> drive.file: create sheets, and add rows only to sheets JARVIS created.
 */
const API = 'https://sheets.googleapis.com/v4/spreadsheets'
export const SHEETS_SCOPES: Record<string, string> = {
  read: `https://www.googleapis.com/auth/spreadsheets.readonly ${DRIVE_METADATA}`,
  write: 'https://www.googleapis.com/auth/drive.file',
}
const MIME = 'application/vnd.google-apps.spreadsheet'
const MAX_TEXT = 6000
/** "A1:C10" or "시트 이름!A1:C10". */
const RANGE_RE = /^([^!/?#]{1,100}!)?[A-Za-z]{1,3}\d{0,7}(:[A-Za-z]{1,3}\d{0,7})?$/

export function sheetsConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, SHEETS_SCOPES, fetchFn)
  return defineConnector({
    id: 'google-sheets',
    name: 'Google Sheets',
    category: 'google',
    platforms: ['web'],
    auth: 'oauth',
    keywords: ['구글시트', '스프레드시트', 'sheets', '시트'],
    description: 'Google Sheets 공식 API. 시트 읽기, 새 시트 작성, JARVIS가 만든 시트에 행 추가.',
    caps: 'read_sheet:r:시트 읽기 create_sheet:w:시트 작성 append_row:w:행 추가',
    args: {
      read_sheet: { query: '시트 이름', id: '시트 링크 또는 ID (선택)', range: '범위 (선택, 예: A1:C10 또는 시트1!A1:C10)' },
      create_sheet: { title: '시트 제목' },
      append_row: { id: '시트 링크 또는 ID (JARVIS가 만든 시트)', query: '시트 이름 (선택)', values: '추가할 값 (쉼표로 구분)' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async read_sheet(ctx, args) {
        const range = str(args.range, 150) || 'A1:Z100'
        if (!RANGE_RE.test(range)) return invalid('범위 형식이 올바르지 않습니다 (예: A1:C10).')
        const f = await findGoogleFile(g, ctx, 'read', args, MIME, '시트')
        if (typeof f === 'string') return invalid(f)
        const r = await g.call<{ values?: unknown[][] }>(ctx, 'read', `${API}/${f.id}/values/${encodeURIComponent(range)}`)
        const text = (r.values ?? []).map((row) => row.join(' | ')).join('\n')
        return { ok: true, summary: `시트: ${f.name ?? range}`, data: { id: f.id, body: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT } }
      },
      async create_sheet(ctx, args) {
        const title = str(args.title, 200)
        if (!title) return invalid('시트 제목이 필요합니다.')
        const s = await g.call<{ spreadsheetId: string }>(ctx, 'write', API, { method: 'POST', body: JSON.stringify({ properties: { title } }) })
        return { ok: true, summary: `시트 작성: ${title}\nhttps://docs.google.com/spreadsheets/d/${s.spreadsheetId}/edit`, data: { id: s.spreadsheetId } }
      },
      async append_row(ctx, args) {
        const values = str(args.values, 5000)
        if (!values) return invalid('추가할 값이 필요합니다.')
        const row = values.split(',').map((v) => v.trim())
        // drive.file lists only sheets JARVIS created, so the name search can't reach other sheets.
        const f = await findGoogleFile(g, ctx, 'write', args, MIME, '시트')
        if (typeof f === 'string') return invalid(f)
        // RAW: text such as "=1+1" is stored as text, never run as a formula.
        await g.call(ctx, 'write', `${API}/${f.id}/values/A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: 'POST', body: JSON.stringify({ values: [row] }) })
        return { ok: true, summary: `시트에 행 추가: ${row.join(' | ')}`, data: { id: f.id } }
      },
    },
  })
}
