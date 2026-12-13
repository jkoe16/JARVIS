/** Which sentences go to the task engine. Loaded through Vite because src/ uses extensionless imports. */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: 'custom', logLevel: 'error' })
after(() => vite.close())
const { looksLikeAction } = await vite.ssrLoadModule('/src/lib/actions.ts')

test('새 앱과 웹 검색 문장은 작업 엔진으로 간다', () => {
  for (const s of ['성적표 시트 읽어줘', '발표 슬라이드 만들어줘', '철수 연락처 찾아줘', '철수 전화번호 알려줘', '구글 할일 보여줘', '유튜브에서 요리 영상 찾아줘', '인터넷에서 환율 검색해줘', '김치 담그는 방법 검색해줘'])
    assert.equal(looksLikeAction(s), true, s)
})
test('일반 대화와 조언 요청은 채팅으로 간다', () => {
  for (const s of ['안녕', '작업 순서를 어떻게 정할까?', '검색 엔진이 뭐야?', '유튜브 좋아해?', '슬라이드 잘 만드는 방법 알려줘'])
    assert.equal(looksLikeAction(s), false, s)
})

test('카카오톡: 보내기 명령은 작업으로, 이야기는 대화로', () => {
  for (const s of ['카톡으로 나한테 우유 사기 보내줘', '카카오톡으로 회의 2시라고 보내줘', '내일 일정 카톡으로 전송해줘']) assert.equal(looksLikeAction(s), true, s)
  for (const s of ['카톡이 뭐야?', '카카오 주가 어떻게 생각해?']) assert.equal(looksLikeAction(s), false, s)
})
