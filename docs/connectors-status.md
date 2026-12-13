# 앱 연결 현황

모든 테스트는 **모의(mock) 테스트**입니다. 실제 서비스 API는 한 번도 호출하지 않았습니다.
실제 연결은 사용자가 키/로그인을 설정한 뒤 직접 확인해야 합니다.

2026-12-13: Google Cloud 프로젝트 `JARVIS`에서 Gmail, Calendar, Drive, Docs, Sheets, Slides, People, Tasks, YouTube API를 켰습니다. OAuth 동의 화면은 외부/테스트 상태입니다. OAuth 클라이언트와 테스트 사용자는 아직 없습니다 (사용자 인증 대기).

| 앱 | 구현된 기능 | 사용자 설정 | 실제 API 연결? | 모의 테스트 | 남은 일 | 다음 |
|---|---|---|---|---|---|---|
| Gmail | 검색, 읽기, 초안, 발송(승인) | `connectors-google.md` 1~5 | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| Google Calendar | 일정 조회, 등록, 삭제(승인, 1개 일치 시만) | Calendar API 사용 + 범위 2개 (`connectors-google.md` 7) | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| Google Drive | 파일 검색, 정보, 업로드·휴지통·공유(승인, JARVIS가 만든 파일만) | Drive API 사용 + 범위 2개 (`connectors-google.md` 8) | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 다른 사람이 만든 파일 삭제·공유는 범위상 불가(의도) | - |
| 네이버 뉴스 | 뉴스 검색(최신순/정확도순, 최대 10개, 링크 포함) | 네이버 검색 API 키 2개 (`connectors-naver.md`) | 아니요 — 키 설정 후 테스트 필요 | 통과 | 실제 키로 검색 테스트 | - |
| Google Docs | 문서 읽기(이름/링크), 새 문서 작성, JARVIS 문서에 내용 추가 | Docs API 사용 + 범위 3개 (`connectors-google.md` 8) | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 사용자가 만든 문서 수정은 범위상 불가(의도) | Google Sheets |
| Google Sheets | 시트 읽기, 새 시트, 행 추가(JARVIS 시트만) | `connectors-google.md` 8 | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| Google Slides | 글자 읽기, 새 발표자료 | `connectors-google.md` 8 | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| Google Contacts | 연락처 검색, 추가 | `connectors-google.md` 8 | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| Google Tasks | 할 일 조회, 추가, 완료 | `connectors-google.md` 8 | 아니요 — 사용자 인증 후 테스트 필요 | 통과 | 실제 로그인 테스트 | - |
| YouTube | 영상 검색 | `YOUTUBE_API_KEY` (`connectors-google.md` 8) | 아니요 — 키 등록 후 테스트 필요 | 통과 | 키 발급 | - |
| 웹 검색 (Tavily) | 검색 답변과 출처 링크 (월 1,000회 무료) | 없음 (`TAVILY_API_KEY`가 Render에 이미 있음) | 아니요 — 배포 후 테스트 필요 | 통과 | 배포 후 실제 검색 테스트 | - |
