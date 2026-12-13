# 카카오톡 나에게 보내기 설정 (사용자 작업)

조사일: 2026-12-13. 근거: [카카오톡 메시지 이해하기](https://developers.kakao.com/docs/latest/ko/kakaotalk-message/common), [REST API](https://developers.kakao.com/docs/latest/ko/kakaotalk-message/rest-api), [쿼터](https://developers.kakao.com/docs/latest/ko/getting-started/quota)

- 무료입니다. 나에게 보내기는 발송 건수 제한이 없고 심사와 비즈 앱 전환도 필요 없습니다.
- 친구에게 보내기는 비즈 앱 전환과 심사가 필요해 지원하지 않습니다.
- 카카오톡 대화를 읽는 공식 API는 사용하지 않습니다.

## 1. 앱 만들기

1. <https://developers.kakao.com>에 로그인 → **앱** → **앱 생성** (이름: JARVIS)
2. **앱 > 플랫폼 키 > REST API 키**에서 리다이렉트 URI 등록: `https://jarvis-pbbo.onrender.com/oauth/kakao/callback`
3. **앱 > 제품 링크 관리 > 웹 도메인**에 `https://jarvis-pbbo.onrender.com` 등록 (메시지의 "자세히 보기" 버튼용)
4. **카카오 로그인 > 사용 설정**을 켭니다.
5. **카카오 로그인 > 동의항목**에서 **카카오톡 메시지 전송(talk_message)**을 **선택 동의**로 설정합니다.

메뉴 이름은 카카오가 바꿀 수 있습니다.

## 2. Render 환경변수

| 이름 | 값 |
|---|---|
| `KAKAO_REST_API_KEY` | 플랫폼 키의 REST API 키 |
| `KAKAO_CLIENT_SECRET` | 같은 화면의 클라이언트 시크릿 코드 |

리다이렉트 URI는 Render 주소로 자동으로 만들어집니다. 다른 주소를 쓸 때만 `KAKAO_REDIRECT_URI`를 등록합니다. 키는 채팅이나 코드에 붙여 넣지 마세요.

## 3. 로그인 (한 번)

JARVIS → **앱** → **카카오 로그인** → **카카오톡 메시지 전송**에 동의합니다. 그 뒤로는 JARVIS를 열면 연결되어 있습니다.

로그인 유지 기간은 약 2개월이고, 마지막 한 달 안에 사용하면 자동으로 연장됩니다. 그 기간에 전혀 쓰지 않으면 다시 로그인해야 합니다.

## 4. 사용

"카톡으로 나한테 우유 사기 보내줘"라고 말하고 실행 버튼으로 승인합니다. 1,000자까지 보낼 수 있고, 200자가 넘으면 나눠서 보냅니다.
