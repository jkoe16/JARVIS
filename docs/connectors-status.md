# 앱 연결 현황

자동 테스트는 모두 **모의(mock) 테스트**입니다. 실제 서비스로 확인한 것은 "실제 API 연결?" 칸에 적습니다.


2026-12-13: Google Cloud 프로젝트 `JARVIS`에서 Gmail, Calendar, Drive, Docs, Sheets, Slides, People, Tasks, YouTube API를 켰습니다. OAuth 동의 화면은 외부/프로덕션 상태입니다(2026-12-13 게시). 실제 로그인을 마쳤고, 8개 Google 앱의 조회를 실제 서버에서 확인했습니다. 작성, 발송, 삭제는 아직 모의 테스트만 했습니다.

| 앱 | 구현된 기능 | 사용자 설정 | 실제 API 연결? | 모의 테스트 | 남은 일 | 다음 |
|---|---|---|---|---|---|---|
| Gmail | 검색, 읽기, 초안, 발송(승인) | `connectors-google.md` 1~5 | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| Google Calendar | 일정 조회, 등록, 삭제(승인, 1개 일치 시만) | Calendar API 사용 + 범위 2개 (`connectors-google.md` 7) | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| Google Drive | 파일 검색, 정보, 업로드·휴지통·공유(승인, JARVIS가 만든 파일만) | Drive API 사용 + 범위 2개 (`connectors-google.md` 8) | 조회만 (2026-12-13) | 통과 | 다른 사람이 만든 파일 삭제·공유는 범위상 불가(의도) | - |
| 네이버 뉴스 | 뉴스 검색 | 없음 | 연결 불가 — 약관이 AI 입력을 금지 (`connectors-naver.md`) | 통과 | 웹 검색의 뉴스 검색으로 대체 | - |
| Google Docs | 문서 읽기(이름/링크), 새 문서 작성, JARVIS 문서에 내용 추가 | Docs API 사용 + 범위 3개 (`connectors-google.md` 8) | 조회만 (2026-12-13) | 통과 | 사용자가 만든 문서 수정은 범위상 불가(의도) | Google Sheets |
| Google Sheets | 시트 읽기, 새 시트, 행 추가(JARVIS 시트만) | `connectors-google.md` 8 | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| Google Slides | 글자 읽기, 새 발표자료 | `connectors-google.md` 8 | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| Google Contacts | 연락처 검색, 추가 | `connectors-google.md` 8 | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| Google Tasks | 할 일 조회, 추가, 완료 | `connectors-google.md` 8 | 조회만 (2026-12-13) | 통과 | 작성 기능 실제 테스트 | - |
| YouTube | 영상 검색 | `YOUTUBE_API_KEY` (`connectors-google.md` 8) | 예 (2026-12-13) | 통과 | - | - |
| 웹 검색 (Tavily) | 검색 답변과 출처 링크, 뉴스 검색 (월 1,000회 무료, 뉴스는 한 번에 2~3회 사용) | 없음 (`TAVILY_API_KEY`가 Render에 이미 있음) | 예 (2026-12-13) | 통과 | - | - |
| 카카오톡 | 나에게 보내기(승인) | `connectors-kakao.md` | 아니요 — 키 등록 후 테스트 필요 | 통과 | 실제 전송 테스트 | 키 발급 |
| Microsoft (Outlook, OneDrive 등) | 없음 | - | 보류 — 앱 등록에 Entra 디렉터리(Azure 무료 계정)가 필요해 사용자가 건너뛰기로 함 (2026-12-13) | - | - | - |
