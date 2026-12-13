import type { AppConnector } from '../types.js'
import { defineConnector, invalid, str } from '../rest.js'
import { DRIVE_METADATA, findGoogleFile, googleAuthError, googleClient } from './common.js'
import type { GoogleOAuth } from './oauth.js'

/**
 * Google Slides connector (official Slides API v1, free).
 *   read  -> presentations.readonly (+ drive.metadata.readonly to find a file by name)
 *   write -> drive.file: create presentations only.
 */
const API = 'https://slides.googleapis.com/v1/presentations'
export const SLIDES_SCOPES: Record<string, string> = {
  read: `https://www.googleapis.com/auth/presentations.readonly ${DRIVE_METADATA}`,
  write: 'https://www.googleapis.com/auth/drive.file',
}
const MIME = 'application/vnd.google-apps.presentation'
const MAX_TEXT = 6000
const MAX_SLIDES = 20

type Presentation = {
  title?: string
  slides?: { pageElements?: { shape?: { text?: { textElements?: { textRun?: { content?: string } }[] } } }[] }[]
}

function slidesText(p: Presentation): string {
  return (p.slides ?? [])
    .map((s, i) => {
      const parts = (s.pageElements ?? []).map((e) => (e.shape?.text?.textElements ?? []).map((t) => t.textRun?.content ?? '').join('').trim()).filter(Boolean)
      return `${i + 1}. ${parts.join(' / ') || '(글자 없음)'}`
    })
    .join('\n')
}

/** Blank lines separate slides; the first line of each is its title, the rest its body. */
function slideRequests(content: string) {
  const blocks = content.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).slice(0, MAX_SLIDES)
  return blocks.flatMap((b, i) => {
    const [title, ...rest] = b.split('\n')
    const body = rest.join('\n').trim()
    const titleId = `jarvis_title_${i}`
    const bodyId = `jarvis_body_${i}`
    return [
      {
        createSlide: {
          slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' },
          placeholderIdMappings: [
            { layoutPlaceholder: { type: 'TITLE', index: 0 }, objectId: titleId },
            { layoutPlaceholder: { type: 'BODY', index: 0 }, objectId: bodyId },
          ],
        },
      },
      { insertText: { objectId: titleId, text: title } },
      ...(body ? [{ insertText: { objectId: bodyId, text: body } }] : []),
    ]
  })
}

export function slidesConnector(oauth: GoogleOAuth, fetchFn: typeof fetch = fetch): AppConnector {
  const g = googleClient(oauth, SLIDES_SCOPES, fetchFn)
  return defineConnector({
    id: 'google-slides',
    name: 'Google Slides',
    category: 'google',
    platforms: ['web'],
    auth: 'oauth',
    keywords: ['구글슬라이드', '슬라이드', 'slides', '발표자료'],
    description: 'Google Slides 공식 API. 발표자료 글자 읽기, 새 발표자료 작성.',
    caps: 'read_slides:r:슬라이드 읽기 create_slides:w:슬라이드 작성',
    args: {
      read_slides: { query: '발표자료 이름', id: '발표자료 링크 또는 ID (선택)' },
      create_slides: { title: '발표자료 제목', content: '내용 (선택. 슬라이드마다 빈 줄로 구분하고 첫 줄은 제목, 나머지는 본문)' },
    },
    connect: (ctx) => g.connect(ctx),
    available: g.available,
    mapError: googleAuthError,
    handlers: {
      async read_slides(ctx, args) {
        const f = await findGoogleFile(g, ctx, 'read', args, MIME, '발표자료')
        if (typeof f === 'string') return invalid(f)
        const p = await g.call<Presentation>(ctx, 'read', `${API}/${f.id}`)
        const text = slidesText(p)
        return { ok: true, summary: `발표자료: ${p.title ?? f.name ?? ''}`, data: { id: f.id, body: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT } }
      },
      async create_slides(ctx, args) {
        const title = str(args.title, 200)
        if (!title) return invalid('발표자료 제목이 필요합니다.')
        const requests = slideRequests(str(args.content, 20_000))
        const p = await g.call<{ presentationId: string }>(ctx, 'write', API, { method: 'POST', body: JSON.stringify({ title }) })
        if (requests.length) await g.call(ctx, 'write', `${API}/${p.presentationId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests }) })
        return { ok: true, summary: `발표자료 작성: ${title}\nhttps://docs.google.com/presentation/d/${p.presentationId}/edit`, data: { id: p.presentationId } }
      },
    },
  })
}
