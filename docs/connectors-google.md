# Gmail · Google Calendar 연결 설정 (사용자 작업)

비용: Google Cloud 프로젝트, Gmail API, Google Calendar API는 무료입니다. 결제 계정을 연결하지 마세요.
API 키와 비밀값은 채팅에 붙여넣지 말고 Render 환경변수에만 입력하세요.

## 1. Google Cloud 프로젝트
1. https://console.cloud.google.com 접속 → 상단 프로젝트 선택 → **새 프로젝트** → 이름 `JARVIS` → 만들기
2. **API 및 서비스 → 라이브러리** → `Gmail API` 검색 → **사용**
3. 같은 곳에서 `Google Calendar API` 검색 → **사용** (캘린더를 쓸 때)

## 2. OAuth 동의 화면 (Google 인증 플랫폼)
1. **API 및 서비스 → OAuth 동의 화면** (또는 "Google 인증 플랫폼") → 시작하기
2. 앱 이름 `JARVIS`, 사용자 지원 이메일: 본인 Gmail
3. 대상(Audience): **외부(External)** → 게시 상태는 **테스트(Testing)** 유지
4. **테스트 사용자**에 본인 Gmail 주소 추가 (추가된 계정만 로그인 가능)
5. **데이터 액세스 → 범위 추가**: `gmail.readonly`, `gmail.compose`, `gmail.send`, `calendar.events.readonly`, `calendar.events`

테스트 모드 제한: 로그인 시 "Google에서 확인하지 않은 앱" 경고가 나오면 **고급 → JARVIS(으)로 이동**을 누르세요(본인 앱이므로 정상).
테스트 모드에서는 로그인 유지(refresh token)가 **7일** 후 만료되어 주 1회 다시 로그인해야 합니다.

## 3. OAuth 클라이언트
1. **사용자 인증 정보(Clients) → 만들기 → OAuth 클라이언트 ID**
2. 애플리케이션 유형: **웹 애플리케이션**
3. 승인된 리디렉션 URI 두 개 추가:
   - `https://<Render 앱 주소>.onrender.com/oauth/google/callback`
   - `http://localhost:3001/oauth/google/callback` (로컬 테스트용)
4. 만들기 → 클라이언트 ID와 클라이언트 보안 비밀번호를 복사(채팅 금지)

## 4. Render 환경변수 (Dashboard → jarvis → Environment)
| 이름 | 값 |
|---|---|
| `GOOGLE_CLIENT_ID` | 3단계의 클라이언트 ID |
| `GOOGLE_CLIENT_SECRET` | 3단계의 보안 비밀번호 |
| `GOOGLE_REDIRECT_URI` | `https://<Render 앱 주소>.onrender.com/oauth/google/callback` |
| `CONNECTOR_TOKEN_KEY` | (선택) 32자 이상 임의 문자열. 5단계를 했을 때만 의미 있음 |

## 5. (선택, 승인 필요) 로그인 유지
`supabase/migrations/005_connector_tokens.sql`은 **새 테이블 하나만** 만듭니다(기존 테이블·데이터 변경 없음).
실행하지 않으면 토큰은 서버 메모리에만 있어, Render 무료 서버가 절전 후 재시작될 때마다 다시 로그인해야 합니다.

## 6. 실제 연결 테스트
배포 후 PowerShell에서:
```powershell
powershell -ExecutionPolicy Bypass -File scripts\gmail-test.ps1
```
조회·검색·읽기·초안 작성까지만 테스트하며 메일은 발송하지 않습니다. 출력 결과를 Claude에게 보내 주세요.

## Google Calendar
- 화면 오른쪽 위 **앱** → Google Calendar → 연결. 권한은 Gmail처럼 나뉩니다.
  - 조회(`calendar.events.readonly`): "내일 일정 알려줘", "이번 주 일정 뭐 있어?"
  - 작성(`calendar.events`): "월요일 3시에 팀 회의 잡아줘" (실행 버튼 승인 후 등록)
  - 발송·삭제(`calendar.events`): "내일 치과 일정 취소해줘" (화면 버튼으로만 승인, 음성 승인 불가)
- 기본 캘린더(primary)만 다룹니다. 참석자 초대나 알림 메일은 보내지 않고(`sendUpdates=none`), 다른 사람이 만든 일정은 지우지 않습니다.
- 지울 일정은 제목 일부와 날짜로 찾고, 정확히 1개가 맞을 때만 지웁니다.
- 날짜·시간은 `APP_TIME_ZONE`(기본 `Asia/Seoul`) 기준입니다. 이미 Gmail로 로그인했다면 캘린더 연결 때 Google 승인 화면이 한 번 더 나옵니다(같은 계정에 권한 추가).

## API (서버, `x-access-token` 필요)
- `GET /api/connectors/status` – Google 설정 여부, 토큰 저장 방식
- `POST /api/connectors/gmail/connect` `{ "scopes": ["read"] }` – 로그인 필요 시 `{ ok:false, code:"auth_required", authUrl }`
- `POST /api/connectors/gmail/permissions` `{ "grant": ["write"] }`
- `POST /api/connectors/execute` `{ "connector":"gmail", "capability":"search_mail", "args":{ "query":"is:unread", "max":5 } }`
  - `read_mail {id}`, `draft_mail {to, subject, body}`, `send_mail {to, subject, body}` (승인 대기 → `/api/connectors/calls/:callId/approve`)
