# JARVIS Windows 백그라운드 시스템 설계 (후속 단계)

이번 단계에서는 설계와 서버 쪽 연결 규약(`server/connectors/localAgent.ts`)만 만들었습니다. 아래 내용은 아직 구현되지 않았습니다.

## 구성

```
[Tauri 2 앱 (Windows)]
 ├─ WebView: 기존 React/Vite UI, HoloAvatar 재사용 (홀로그램 독립 창)
 ├─ Rust 코어
 │   ├─ 시스템 트레이: 열기 / 숨기기 / 백그라운드 대기 켜기·끄기 / 종료
 │   ├─ 창 닫기 → 숨김 처리 (프로세스 유지)
 │   ├─ 단일 인스턴스 (tauri-plugin-single-instance)
 │   ├─ 로그인 시 자동 실행 (tauri-plugin-autostart)
 │   └─ 오류 복구: 호출어 엔진 프로세스 감시 및 재시작
 ├─ 호출어 엔진 (별도 프로세스, 로컬 처리): '자비스' 감지 → 홀로그램 창 표시
 ├─ 음성 대화 엔진 (분리): 감지 이후의 음성 인식·합성, 기존 voice.ts 로직 재사용
 └─ 로컬 에이전트: 서버로 WebSocket 연결 → AgentRequest 수신 → 허용된 기능만 실행 → AgentResponse
        │
[기존 Render 서버 (Node/Express)] ── Groq→Gemini, Supabase 기억, 작업 엔진 (변경 없음)
   └─ ConnectorManager: localAgentConnector()가 Windows 앱 항목을 'planned'에서 'real'로 교체
```

## 원칙

- 서버는 PC에서 직접 아무것도 실행하지 않습니다. 실행은 항상 PC의 에이전트가 허용 목록 안에서만 합니다.
- 파일 삭제, 명령 실행, 인쇄, 외부 전송 같은 `dangerous` 기능은 ConnectorManager의 승인 절차를 거칩니다.
- 호출어 감지는 로컬에서만 처리하고 음성을 상시 외부로 보내지 않습니다. 무료 엔진만 사용합니다.
- PC가 꺼져 있거나 절전 중이면 호출어 감지와 에이전트가 모두 멈춥니다. 서버는 이 상태를 `agent_offline`(연결 상태 `unavailable`)으로 보고합니다.
- API 키는 서버 환경변수에만 둡니다. 데스크톱 앱에는 `APP_ACCESS_TOKEN`만 OS 자격 증명 저장소에 보관합니다.

## 다음 단계 작업 순서

1. Tauri 2 프로젝트 `desktop/` 추가 (기존 `dist` 빌드를 그대로 로드)
2. 트레이, 숨김, 단일 인스턴스, 자동 실행
3. 로컬 에이전트 WebSocket과 서버 쪽 transport 구현
4. 메모장·계산기 실행/종료, 창 활성화, 텍스트 입력·저장
5. 로컬 호출어 엔진 연결과 홀로그램 창 호출
