import type { AppConnector } from './types.js'

/**
 * Mock connector: simulated only, never touches a real service or the PC.
 * Used by tests and to try the connector flow (connect, permissions, approval, sequence) end to end.
 */
export function mockConnector(id = 'mock-notes'): AppConnector {
  const notes = new Map<string, string[]>() // per user, in memory
  return {
    info: {
      id,
      name: '모의 메모 앱',
      category: 'test',
      platforms: ['web'],
      mode: 'mock',
      auth: 'none',
      keywords: ['모의', '테스트', 'mock'],
      description: '실제 서비스에 연결되지 않는 테스트용 앱입니다.',
      capabilities: [
        { name: 'list_notes', label: '메모 조회', risk: 'read', scope: 'read', needsApproval: false },
        { name: 'add_note', label: '메모 추가', risk: 'write', scope: 'write', needsApproval: false, args: { text: '메모 내용' } },
        { name: 'send_note', label: '메모 전송(모의)', risk: 'dangerous', scope: 'dangerous', needsApproval: true, args: { to: '받는 사람', text: '내용' } },
        { name: 'fail', label: '실패 시험', risk: 'read', scope: 'read', needsApproval: false },
      ],
    },
    async connect() {
      return { ok: true }
    },
    async execute(ctx, capability, args) {
      const list = notes.get(ctx.userId) ?? []
      switch (capability) {
        case 'list_notes':
          return { ok: true, summary: `[모의] 메모 ${list.length}개`, data: [...list] }
        case 'add_note': {
          const text = typeof args.text === 'string' ? args.text.trim() : ''
          if (!text) return { ok: false, error: '메모 내용이 없습니다.', code: 'invalid_args' }
          notes.set(ctx.userId, [...list, text])
          return { ok: true, summary: `[모의] 메모 추가: ${text}` }
        }
        case 'send_note':
          return { ok: true, summary: `[모의] ${String(args.to ?? '')}에게 전송한 것으로 처리 (실제 전송 없음)` }
        case 'fail':
          throw new Error('mock failure')
        default:
          return { ok: false, error: '지원하지 않는 기능입니다.', code: 'not_supported' }
      }
    },
  }
}
