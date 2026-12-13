# JARVIS

개인 AI 비서 웹앱 (1단계: 텍스트 대화).

- 프론트엔드: React + Vite + TypeScript + Tailwind CSS (`src/`)
- 서버: Node.js + Express + 무료 AI 자동 전환: 1순위 Groq → 2순위 Gemini (무료 모델만 사용) (`server/`), API 키는 서버 환경변수로만 관리

## 로컬 실행

```bash
npm install
export GEMINI_API_KEY=...   # .env.example 참고
npm run dev:server             # API 서버 :3001
npm run dev                    # 프론트 :5173 (/api 프록시)
```

## 빌드 / 배포

```bash
npm run build && npm start     # :3001 에서 프론트+API 함께 제공
```

Render: 저장소 연결 후 `render.yaml` 사용, `GEMINI_API_KEY`, `GROQ_API_KEY`(둘 중 하나 이상 필수)와 `APP_ACCESS_TOKEN`(권장) 설정.

## 장기 기억 (Supabase, 선택)

1. Supabase 무료 프로젝트 생성 → SQL Editor에서 `supabase/migrations/001_memory.sql` 실행
2. Render 환경변수에 `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` 추가
3. 화면 오른쪽 위 **기억** 버튼에서 기억/대화 기록 관리

설정하지 않으면 기억 없이 대화만 동작합니다. `APP_ACCESS_TOKEN`에 쉼표로 여러 토큰을 넣으면 토큰마다 기억이 분리됩니다. 첫 번째 토큰은 토큰 설정 전의 기억을 그대로 이어서 사용합니다.

### 프로젝트 관리 (선택)
Supabase SQL Editor에서 `supabase/migrations/003_projects.sql`을 실행하면 프로젝트·작업·결정 이력이 자동으로 기록됩니다. 실행하지 않아도 기존 기억 기능은 그대로 동작합니다.

작업 실행 기록을 계속 보관하려면 `supabase/migrations/004_actions.sql`도 실행하세요. 실행하지 않아도 작업 실행은 되지만 기록은 서버가 재시작되면 사라집니다. 실행 가능한 도구는 프로젝트·작업 조회, 작업 등록, 작업 상태 변경뿐이며, 변경 작업은 화면에서 `실행`을 눌러야 반영됩니다.

**오늘 브리핑**: "오늘 브리핑"(음성은 "자비스, 오늘 브리핑")이라고 하면 오늘 날씨, 오늘 일정, 하루 안에 온 안 읽은 메일, 현재 프로젝트의 남은 작업을 한 번에 알려 줍니다. 연결된 앱만 쓰고 조회만 하므로 승인 없이 바로 실행되며, 한 앱이 실패해도 나머지 결과는 알려 줍니다.

**네이버 뉴스**: 네이버 검색 API 키를 서버 환경변수에 넣고 앱 버튼에서 연결하면 "인공지능 뉴스 알려줘"처럼 뉴스를 찾을 수 있습니다. 설정 방법은 `docs/connectors-naver.md`를 참고하세요.

**알림 리마인더**: "30분 뒤에 빨래 꺼내라고 알려줘", "내일 9시에 회의 준비 알려줘"처럼 말하면 승인 후 알림이 등록되고, 그 시간에 브라우저 알림과 음성, 대화창으로 알려 줍니다. "알림 목록 보여줘", "빨래 알림 취소해줘"도 됩니다.
- JARVIS 화면이 열려 있을 때만 울립니다. 닫혀 있는 동안 지난 알림은 다음에 열 때 "놓친 알림"으로 알려 줍니다.
- 처음 알림을 승인할 때 브라우저가 알림 허용을 묻습니다. 허용하지 않아도 대화창과 음성으로는 알려 줍니다.
- 알림을 계속 보관하려면 Supabase에서 `supabase/migrations/006_reminders.sql`을 실행하세요. 실행하지 않으면 서버가 재시작될 때(Render 무료는 잠들면 재시작) 대기 중인 알림이 사라집니다.

**날씨**: "오늘 날씨 어때", "내일 부산 비 와?", "우산 챙겨야 해?", "오늘 미세먼지 어때?"처럼 물으면 날씨, 기온, 비 올 확률, 미세먼지를 알려 줍니다 (오늘부터 7일까지, 미세먼지는 자료가 있는 약 5일까지). 미세먼지 등급은 환경부 예보 기준(PM10 30/80/150, PM2.5 15/35/75 ㎍/㎥, 둘 중 나쁜 쪽)이고, 값은 측정소 측정값이 아니라 약 45km 격자의 예보 모델 값이라 에어코리아와 다를 수 있습니다. 키나 연결이 필요 없고, 지역을 말하지 않으면 서울(환경변수 `WEATHER_PLACE`로 바꿀 수 있음) 날씨입니다. 날씨 데이터는 [Open-Meteo](https://open-meteo.com/) (비상업적 이용 무료, CC BY 4.0), 미세먼지는 Open-Meteo가 제공하는 CAMS(Copernicus Atmosphere Monitoring Service) 예보, 지역 검색은 Open-Meteo가 쓰는 [GeoNames](https://www.geonames.org/) 자료입니다. 상업적으로 쓰려면 Open-Meteo 유료 플랜이 필요합니다.
