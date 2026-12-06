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
