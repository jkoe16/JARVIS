import type { AppConnector } from '../types.js'
import { defineConnector, invalid, str } from '../rest.js'
import { DRIVE_METADATA, findGoogleFile, googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Docs connector (official Docs API v1, free).
 *   read  -> documents.readonly (+ drive.metadata.readonly to find a document by name)
 *   write -> drive.file: create documents, and add text only to documents JARVIS created
 *            (it can never change the user's other documents).
 */
const API = 'https://docs.googleapis.com/v1/documents'
export const DOCS_SCOPES: Record<string, string> = {
  read: `https://www.googleapis.com/auth/documents.readonly ${DRIVE_METADATA}`,
  write: 'https://www.googleapis.com/auth/drive.file',
}
const MIME = 'application/vnd.google-apps.document'
const MAX_TEXT = 6000

type Doc = {
  documentId: string
  title?: string
  body?: { content?: { endIndex?: number; paragraph?: { elements?: { textRun?: { content?: string } }[] } }[] }
}

export function docText(d: Doc): string {
  return (d.body?.content ?? []).flatMap((c) => c.paragraph?.elements ?? []).map((e) => e.textRun?.content ?? '').join('')
}

export function docsConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, DOCS_SCOPES, fetchFn)
  return defineConnector({
    id: 'google-docs',
    name: 'Google Docs',
    category: 'google',
    platforms: ['web'],
    auth: 'oauth',
    keywords: ['구글문서', '구글독스', 'docs', '문서'],
    description: 'Google Docs 공식 API. 문서 읽기, 새 문서 작성, JARVIS가 만든 문서에 내용 추가.',
    caps: 'read_doc:r:문서 읽기 create_doc:w:문서 작성 append_doc:w:문서에 내용 추가',
    args: {
      read_doc: { query: '문서 이름', id: '문서 링크 또는 ID (선택)' },
      create_doc: { title: '문서 제목', content: '본문 (선택)' },
      append_doc: { id: '문서 링크 또는 ID (JARVIS가 만든 문서)', query: '문서 이름 (선택)', content: '추가할 내용' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async read_doc(ctx, args) {
        const f = await findGoogleFile(g, ctx, 'read', args, MIME, '문서')
        if (typeof f === 'string') return invalid(f)
        const d = await g.call<Doc>(ctx, 'read', `${API}/${f.id}`)
        const text = docText(d).trim()
        const shown = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
        return { ok: true, summary: `문서: ${d.title ?? f.name ?? ''}`, data: { id: d.documentId, title: d.title, body: shown, truncated: text.length > MAX_TEXT } }
      },
      async create_doc(ctx, args) {
        const title = str(args.title, 200)
        if (!title) return invalid('문서 제목이 필요합니다.')
        const content = typeof args.content === 'string' ? args.content.slice(0, 50_000) : ''
        const d = await g.call<Doc>(ctx, 'write', API, { method: 'POST', body: JSON.stringify({ title }) })
        if (content.trim())
          await g.call(ctx, 'write', `${API}/${d.documentId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] }) })
        return { ok: true, summary: `문서 작성: ${title}\nhttps://docs.google.com/document/d/${d.documentId}/edit`, data: { id: d.documentId } }
      },
      async append_doc(ctx, args) {
        const content = typeof args.content === 'string' ? args.content.slice(0, 50_000) : ''
        if (!content.trim()) return invalid('추가할 내용이 필요합니다.')
        // drive.file lists only documents JARVIS created, so the name search can't reach other documents.
        const f = await findGoogleFile(g, ctx, 'write', args, MIME, '문서')
        if (typeof f === 'string') return invalid(f)
        const d = await g.call<Doc>(ctx, 'write', `${API}/${f.id}`)
        const end = (d.body?.content ?? []).reduce((m, c) => Math.max(m, c.endIndex ?? 1), 1)
        await g.call(ctx, 'write', `${API}/${f.id}:batchUpdate`, {
          method: 'POST',
          body: JSON.stringify({ requests: [{ insertText: { location: { index: Math.max(1, end - 1) }, text: `\n${content}` } }] }),
        })
        return { ok: true, summary: `문서에 내용 추가: ${d.title ?? ''}`, data: { id: f.id } }
      },
    },
  })
}
