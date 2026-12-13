import { randomBytes } from 'node:crypto'
import type { AppConnector, Args, ConnectorContext } from '../types.js'
import { defineConnector, EMAIL_RE, int, invalid, listSummary, str } from '../rest.js'
import { googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Drive connector (official Drive API v3, free).
 *   read      -> drive.metadata.readonly (search, file info: names and links, not contents)
 *   dangerous -> drive.file (upload, move to trash, share). drive.file only reaches files JARVIS created
 *                or the user opened with JARVIS, so it can never trash or share the user's other files.
 */
const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink'
export const DRIVE_SCOPES: Record<string, string> = {
  read: 'https://www.googleapis.com/auth/drive.metadata.readonly',
  dangerous: 'https://www.googleapis.com/auth/drive.file',
}
const FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,size'
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/

type File = { id: string; name: string; mimeType?: string; modifiedTime?: string; webViewLink?: string; size?: string }

/** Drive query string literal: backslash and quote escaped. */
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const row = (f: File) => `${f.name}${f.modifiedTime ? ` (${f.modifiedTime.slice(0, 10)})` : ''}`

export function driveConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, DRIVE_SCOPES, fetchFn)

  async function search(ctx: ConnectorContext, scope: string, query: string, max: number): Promise<File[]> {
    const q = new URLSearchParams({ q: `name contains ${lit(query)} and trashed = false`, pageSize: String(max), fields: `files(${FIELDS})`, orderBy: 'modifiedTime desc' })
    return (await g.call<{ files?: File[] }>(ctx, scope, `${API}/files?${q}`)).files ?? []
  }

  /** Exactly one file by id or by name search; otherwise a clear error (never guesses for dangerous steps). */
  async function one(ctx: ConnectorContext, scope: string, args: Args): Promise<File | string> {
    const id = str(args.id, 200)
    if (id) {
      if (!ID_RE.test(id)) return '파일 ID 형식이 올바르지 않습니다.'
      return g.call<File>(ctx, scope, `${API}/files/${id}?fields=${FIELDS}`)
    }
    const query = str(args.query, 200)
    if (!query) return '파일 이름(검색어)이나 ID가 필요합니다.'
    const found = await search(ctx, scope, query, 5)
    if (!found.length) return `'${query}' 이름의 파일이 없습니다.`
    if (found.length > 1) return `'${query}'에 맞는 파일이 ${found.length}개 이상이라 실행하지 않았습니다 (${found.map((f) => f.name).join(', ')}). 이름을 더 정확히 말해 주세요.`
    return found[0]
  }

  return defineConnector({
    id: 'google-drive',
    name: 'Google Drive',
    category: 'google',
    platforms: ['web', 'android'],
    auth: 'oauth',
    keywords: ['구글드라이브', '드라이브', 'drive', '파일'],
    description: 'Google Drive 공식 API. 조회는 이름·링크만, 업로드·삭제(휴지통)·공유는 승인 후 JARVIS가 만든 파일에만 실행합니다.',
    caps: 'search_files:r:파일 검색 file_info:r:파일 정보 upload_file:d:파일 업로드 delete_file:d:파일 삭제(휴지통) share_file:d:파일 공유',
    args: {
      search_files: { query: '파일 이름 검색어', max: '최대 개수 (1~20)' },
      file_info: { query: '파일 이름', id: '파일 ID (선택)' },
      upload_file: { name: '파일 이름 (예: 메모.txt)', content: '내용 (텍스트)' },
      delete_file: { query: '파일 이름 (정확히 1개일 때만)', id: '파일 ID (선택)' },
      share_file: { query: '파일 이름 (정확히 1개일 때만)', id: '파일 ID (선택)', email: '공유할 사람 이메일', role: '권한 (reader 또는 writer, 기본 reader)' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async search_files(ctx, args) {
        const query = str(args.query, 200)
        if (!query) return invalid('검색할 파일 이름이 필요합니다.')
        const files = await search(ctx, 'read', query, int(args.max, 10, 1, 20))
        return { ok: true, summary: listSummary(`'${query}' 파일`, files, row), data: files }
      },
      async file_info(ctx, args) {
        const f = await one(ctx, 'read', args)
        if (typeof f === 'string') return invalid(f)
        return { ok: true, summary: `${f.name} (${f.mimeType ?? ''}, 수정 ${f.modifiedTime?.slice(0, 10) ?? '-'})${f.webViewLink ? `\n${f.webViewLink}` : ''}`, data: f }
      },
      async upload_file(ctx, args) {
        const name = str(args.name, 200)
        const content = typeof args.content === 'string' ? args.content.slice(0, 1_000_000) : ''
        if (!name || /[\r\n/\\]/.test(name)) return invalid('파일 이름이 올바르지 않습니다.')
        const boundary = `jarvis${randomBytes(12).toString('hex')}`
        const body = [
          `--${boundary}`,
          'Content-Type: application/json; charset=UTF-8',
          '',
          JSON.stringify({ name, mimeType: 'text/plain' }),
          `--${boundary}`,
          'Content-Type: text/plain; charset=UTF-8',
          '',
          content,
          `--${boundary}--`,
        ].join('\r\n')
        const f = await g.call<File>(ctx, 'dangerous', UPLOAD, { method: 'POST', body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } })
        return { ok: true, summary: `Drive에 업로드: ${f.name}${f.webViewLink ? `\n${f.webViewLink}` : ''}`, data: f }
      },
      async delete_file(ctx, args) {
        const f = await one(ctx, 'dangerous', args)
        if (typeof f === 'string') return invalid(f)
        // Trash, not permanent delete: the user can restore it from Drive's trash for 30 days.
        await g.call(ctx, 'dangerous', `${API}/files/${f.id}?fields=id`, { method: 'PATCH', body: JSON.stringify({ trashed: true }) })
        return { ok: true, summary: `휴지통으로 이동: ${f.name} (30일 안에 Drive 휴지통에서 복원 가능)`, data: { id: f.id } }
      },
      async share_file(ctx, args) {
        const email = str(args.email, 320)
        if (!EMAIL_RE.test(email)) return invalid('공유할 사람의 이메일 주소가 올바르지 않습니다.')
        const role = str(args.role, 10) === 'writer' ? 'writer' : 'reader'
        const f = await one(ctx, 'dangerous', args)
        if (typeof f === 'string') return invalid(f)
        await g.call(ctx, 'dangerous', `${API}/files/${f.id}/permissions?sendNotificationEmail=false`, { method: 'POST', body: JSON.stringify({ type: 'user', role, emailAddress: email }) })
        return { ok: true, summary: `공유: ${f.name} → ${email} (${role === 'writer' ? '편집' : '보기'} 권한, 알림 메일 없음)`, data: { id: f.id } }
      },
    },
  })
}
