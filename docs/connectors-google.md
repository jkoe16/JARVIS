# Gmail 연결 설정 (사용자 작업)

비용: Google Cloud 프로젝트와 Gmail API는 무료입니다. 결제 계정을 연결하지 마세요.
API 키와 비밀값은 채팅에 붙여넣지 말고 Render 환경변수에만 입력하세요.

## 0. 접근 잠금 (먼저, 필수)
Render 환경변수 `APP_ACCESS_TOKEN`에 긴 임의 문자열을 넣으세요. 이 값이 없으면 주소를 아는 누구나 JARVIS를 쓸 수 있어서, 서버가 Google 계정 연결을 거부합니다.
JARVIS를 열면 같은 값을 한 번 입력합니다. 첫 번째 토큰은 지금까지의 기억을 그대로 이어서 사용합니다.

## 1. Google Cloud 프로젝트
1. https://console.cloud.google.com 접속 → 상단 프로젝트 선택 → **새 프로젝트** → 이름 `JARVIS` → 만들기
2. **API 및 서비스 → 라이브러리** → `Gmail API` 검색 → **사용**

## 2. OAuth 동의 화면 (Google 인증 플랫폼)
1. **API 및 서비스 → OAuth 동의 화면** (또는 "Google 인증 플랫폼") → 시작하기
2. 앱 이름 `JARVIS`, 사용자 지원 이메일: 본인 Gmail
3. 대상(Audience): **외부(External)** → **브랜딩**에 홈페이지와 개인정보처리방침(`/privacy.html`) 주소를 넣고 **앱 게시** (2026-12-13 완료)
4. 게시 전 테스트 상태로 쓸 때만: **테스트 사용자**에 본인 Gmail 주소 추가
5. **데이터 액세스 → 범위 추가**: `gmail.readonly`, `gmail.compose`, `gmail.send`

로그인 시 "Google에서 확인하지 않은 앱" 경고가 나오면 **고급 → JARVIS(으)로 이동**을 누르세요(본인 앱이므로 정상).
테스트 상태에서 한 로그인은 **7일** 후 만료됩니다. 게시한 뒤 한 번 다시 로그인하면 이 제한이 없어집니다.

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
| `CONNECTOR_TOKEN_KEY` | (선택) 32자 이상 임의 문자열. 비워 두면 Supabase 서버 키에서 암호화 키를 만듭니다(그 키를 바꾸면 다시 로그인) |

## 5. (승인 필요) 로그인 유지
`supabase/migrations/005_connector_tokens.sql`은 **새 테이블 하나만** 만듭니다(기존 테이블·데이터 변경 없음).
실행하지 않으면 토큰은 서버 메모리에만 있어, Render 무료 서버가 절전 후 재시작될 때마다 다시 로그인해야 합니다.

## 자동 연결 방식
- API 키를 쓰는 앱은 서버에 키가 있으면 저절로 켜집니다.
- Google 앱은 상단 '앱' 버튼 → **Google 로그인** 한 번으로 모두 켜집니다. 승인 화면에서 뺀 권한은 꺼진 채로 남습니다.
- 앱이나 권한을 끄면 다시 켤 때까지 꺼져 있습니다. 로그인과 같은 곳에 저장되므로 5단계를 해야 재시작 뒤에도 유지됩니다.
- 발송·삭제·공유는 켜져 있어도 실행할 때마다 화면 승인이 필요합니다.
- 새 앱은 커넥터에 `available()`만 있으면 같은 방식으로 동작합니다(`defineConnector`의 API 키 앱은 자동).

## 6. 실제 연결 테스트
배포 후 PowerShell에서:
```powershell
powershell -ExecutionPolicy Bypass -File scripts\gmail-test.ps1
```
조회·검색·읽기·초안 작성까지만 테스트하며 메일은 발송하지 않습니다. 출력 결과를 Claude에게 보내 주세요.

## 7. Google Calendar (같은 프로젝트, 추가 환경변수 없음)
1. **API 및 서비스 → 라이브러리** → `Google Calendar API` 검색 → **사용** (무료)
2. **OAuth 동의 화면 → 데이터 액세스 → 범위 추가**: `calendar.events.readonly`, `calendar.events`
3. JARVIS 상단 '앱' 버튼 → **Google 로그인** (모든 Google 앱 공통).

권한: 조회 → `calendar.events.readonly`, 등록·삭제 → `calendar.events`. 기본(primary) 캘린더만 쓰고, 참석자를 넣지 않으며 초대 메일도 보내지 않습니다(`sendUpdates=none`).
삭제는 화면 버튼 승인 후에만 실행되고, 제목이 맞는 다가오는 일정이 정확히 1개일 때만 지웁니다(0개·여러 개면 삭제하지 않음). 다른 사람이 만든 일정(초대받은 일정)은 지우지 않습니다.
시간은 한국 시간(Asia/Seoul) 기준입니다.

## 8. 다른 Google 앱 (같은 프로젝트, 추가 환경변수 없음)
각 앱마다 **API 및 서비스 → 라이브러리**에서 API를 **사용**으로 바꾸고, **OAuth 동의 화면 → 데이터 액세스**에 범위를 추가하세요. 모두 무료입니다.
Google 로그인 한 번으로 아래 앱이 모두 켜집니다.

| 앱 | 사용할 API | 범위 (조회 / 작성 / 발송·삭제) | 참고 |
|---|---|---|---|
| Google Drive | Google Drive API | `drive.metadata.readonly` / - / `drive.file` | 조회는 이름·링크만. 업로드·휴지통 이동·공유는 JARVIS가 만든 파일에만, 승인 후 실행 |
| Google Docs | Google Docs API (+ Drive API) | `documents.readonly` + `drive.metadata.readonly` / `drive.file` / - | 읽기는 이름 또는 링크로. 작성은 새 문서, 내용 추가는 JARVIS가 만든 문서만 |
| Google Sheets | Google Sheets API (+ Drive API) | `spreadsheets.readonly` + `drive.metadata.readonly` / `drive.file` / - | 행 추가는 JARVIS가 만든 시트만. 값은 수식이 아닌 글자로 저장 |
| Google Slides | Google Slides API (+ Drive API) | `presentations.readonly` + `drive.metadata.readonly` / `drive.file` / - | 글자 읽기, 새 발표자료 작성 |
| Google Contacts | People API | `contacts.readonly` / `contacts` / - | 검색과 추가만. 수정·삭제 기능 없음 |
| Google Tasks | Google Tasks API | `tasks.readonly` / `tasks` / - | 기본 목록만. JARVIS 프로젝트 작업과 별개 |
| YouTube | YouTube Data API v3 | 로그인 없음. Render 환경변수 `YOUTUBE_API_KEY` | 영상 검색만. 하루 무료 할당량이 있음. Google이 `drive.file`과 YouTube 범위를 한 번에 요청하지 못하게 해서 API 키를 씀. 키는 **사용자 인증 정보 → API 키**에서 만들고 YouTube Data API v3로 제한 |

## API (서버, `x-access-token` 필요)
- `GET /api/connectors/status` – Google 설정 여부, 로그인 여부, 토큰 저장 방식
- `POST /api/connectors/google/login` – 모든 Google 앱 권한을 한 번에 요청하는 `authUrl`
- `POST /api/connectors/google/logout` – 로그인 삭제, Google에서 권한 취소
- `POST /api/connectors/gmail/connect` `{ "scopes": ["read"] }` – 로그인 필요 시 `{ ok:false, code:"auth_required", authUrl }`
- `POST /api/connectors/gmail/permissions` `{ "grant": ["write"] }`
- `POST /api/connectors/execute` `{ "connector":"gmail", "capability":"search_mail", "args":{ "query":"is:unread", "max":5 } }`
  - `read_mail {id}`, `draft_mail {to, subject, body}`, `send_mail {to, subject, body}` (승인 대기 → `/api/connectors/calls/:callId/approve`)
- `POST /api/connectors/execute` `{ "connector":"google-calendar", "capability":"list_events", "args":{ "from":"2026-12-08", "to":"2026-12-08" } }`
  - `create_event {summary, start, end?, description?, location?}`, `delete_event {query, date?}` 또는 `{id}` (승인 대기)
