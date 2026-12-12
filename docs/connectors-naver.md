# 네이버 뉴스 연결 설정 (사용자 작업)

JARVIS의 네이버 뉴스 앱은 네이버 검색 API로 뉴스 기사를 **찾기만** 합니다 (읽기 전용). 로그인은 없고, 키는 서버 환경변수에만 둡니다.

## 1. 키 발급 (둘 중 하나)

**A. NAVER Developers** (`openapi.naver.com`)
1. https://developers.naver.com 에서 로그인 → Application → 애플리케이션 등록
2. 사용 API에 **검색** 추가 (환경을 물으면 **WEB 설정**을 고르고 Render 주소를 넣습니다)
3. 발급된 Client ID, Client Secret 확인

**B. NAVER API HUB** (Naver Cloud Platform)
Naver Cloud 콘솔의 NAVER API HUB에서 검색 API를 신청하고 Client ID, Client Secret을 확인합니다.
요금과 무료 한도는 콘솔에서 먼저 확인하세요. NAVER Developers 키는 API HUB에서 쓸 수 없고, 그 반대도 마찬가지입니다.

검색 API의 하루 호출 한도는 25,000회입니다. 한도를 넘으면 JARVIS는 재시도하지 않고 "사용 한도를 넘었습니다"라고 알려 줍니다.

## 2. Render 환경변수 (Dashboard → jarvis → Environment)

- A를 쓰면: `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`
- B를 쓰면: `NAVER_API_HUB_KEY_ID`, `NAVER_API_HUB_KEY` (둘 다 있으면 B를 먼저 씁니다)

## 3. 사용

1. 화면 상단 **앱** 버튼 → 네이버 뉴스 → 연결
2. "인공지능 뉴스 3개 알려줘", "날씨 기사 찾아줘"처럼 주제를 넣어 말합니다 (네이버 검색은 주제가 필요합니다). 조회만 하므로 승인 없이 바로 실행됩니다.
3. 결과에는 기사 제목, 시간(한국 시간), 링크가 나옵니다. 음성으로는 링크를 읽지 않습니다.
