import type { AppConnector, AuthKind, Capability, Category, ConnectorInfo, Platform, Risk } from './types.js'

/**
 * Catalog of apps JARVIS will connect to. All entries are 'planned': they can be listed and
 * selected, but executing reports "not supported yet" until a real connector replaces them
 * (manager.register(realConnector, { replace: true })).
 *
 * To add an app: add one line below, or register your own AppConnector at startup.
 * Capability spec: 'name:r|w|d:label'. r = read, w = write, d = dangerous (send/delete/outside transfer,
 * always needs approval). The scope of a capability is its risk level, so read access can be
 * granted without write access.
 */
type Entry = [id: string, name: string, category: Category, platforms: Platform[], auth: AuthKind, keywords: string, caps: string]

const W: Platform[] = ['web']
const WA: Platform[] = ['web', 'android']
const WIN: Platform[] = ['windows']
const AND: Platform[] = ['android']
const ALL: Platform[] = ['web', 'windows', 'android']

const ENTRIES: Entry[] = [
  // Google
  ['gmail', 'Gmail', 'google', WA, 'oauth', 'gmail 지메일 구글메일 메일 이메일', 'search_mail:r:메일 검색 read_mail:r:메일 읽기 draft_mail:w:임시보관 작성 send_mail:d:메일 발송'],
  ['google-calendar', 'Google Calendar', 'google', WA, 'oauth', '구글캘린더 캘린더 일정 스케줄 약속', 'list_events:r:일정 조회 create_event:w:일정 등록 delete_event:d:일정 삭제'],
  ['google-drive', 'Google Drive', 'google', WA, 'oauth', '구글드라이브 드라이브 drive 파일', 'search_files:r:파일 검색 upload_file:d:파일 업로드 delete_file:d:파일 삭제'],
  ['google-docs', 'Google Docs', 'google', W, 'oauth', '구글문서 구글독스 docs 문서', 'read_doc:r:문서 읽기 create_doc:w:문서 작성 edit_doc:w:문서 수정'],
  ['google-sheets', 'Google Sheets', 'google', W, 'oauth', '구글시트 스프레드시트 sheets 시트', 'read_sheet:r:시트 읽기 update_sheet:w:시트 수정'],
  ['google-slides', 'Google Slides', 'google', W, 'oauth', '구글슬라이드 슬라이드 slides 발표자료', 'read_slides:r:슬라이드 읽기 create_slides:w:슬라이드 작성'],
  ['google-contacts', 'Google Contacts', 'google', WA, 'oauth', '구글연락처 연락처 주소록', 'search_contacts:r:연락처 검색 add_contact:w:연락처 추가'],
  ['google-tasks', 'Google Tasks', 'google', WA, 'oauth', '구글태스크 tasks 할일', 'list_tasks:r:할 일 조회 add_task:w:할 일 추가'],
  ['google-maps', 'Google Maps', 'google', WA, 'api_key', '구글지도 구글맵 지도 길찾기 경로', 'search_place:r:장소 검색 directions:r:길찾기'],
  ['google-meet', 'Google Meet', 'google', WA, 'oauth', '구글미트 meet 화상회의', 'create_meeting:w:회의 만들기'],
  // Microsoft
  ['outlook', 'Outlook', 'microsoft', WA, 'oauth', '아웃룩 outlook 메일 이메일', 'search_mail:r:메일 검색 read_mail:r:메일 읽기 send_mail:d:메일 발송 list_events:r:일정 조회'],
  ['onedrive', 'OneDrive', 'microsoft', ALL, 'oauth', '원드라이브 onedrive 파일', 'search_files:r:파일 검색 upload_file:d:파일 업로드 delete_file:d:파일 삭제'],
  ['ms-word', 'Word', 'microsoft', ['web', 'windows'], 'oauth', '워드 word 문서', 'read_doc:r:문서 읽기 create_doc:w:문서 작성'],
  ['ms-excel', 'Excel', 'microsoft', ['web', 'windows'], 'oauth', '엑셀 excel 표 스프레드시트', 'read_sheet:r:시트 읽기 update_sheet:w:시트 수정'],
  ['ms-powerpoint', 'PowerPoint', 'microsoft', ['web', 'windows'], 'oauth', '파워포인트 ppt powerpoint 발표자료', 'read_slides:r:슬라이드 읽기 create_slides:w:슬라이드 작성'],
  ['ms-teams', 'Teams', 'microsoft', ALL, 'oauth', '팀즈 teams', 'read_messages:r:메시지 읽기 send_message:d:메시지 전송'],
  ['ms-todo', 'Microsoft To Do', 'microsoft', ALL, 'oauth', '투두 todo 할일', 'list_tasks:r:할 일 조회 add_task:w:할 일 추가'],
  ['onenote', 'OneNote', 'microsoft', ALL, 'oauth', '원노트 onenote 노트 메모', 'read_note:r:노트 읽기 create_note:w:노트 작성'],
  // Messengers: sending is always dangerous (approval).
  ['kakaotalk', '카카오톡', 'messenger', ['windows', 'android'], 'oauth', '카카오톡 카톡 카카오', 'send_to_me:d:나에게 보내기 send_message:d:메시지 전송'],
  ['discord', 'Discord', 'messenger', ALL, 'oauth', '디스코드 discord', 'read_messages:r:메시지 읽기 send_message:d:메시지 전송'],
  ['slack', 'Slack', 'messenger', ALL, 'oauth', '슬랙 slack', 'read_messages:r:메시지 읽기 send_message:d:메시지 전송'],
  ['telegram', 'Telegram', 'messenger', ALL, 'api_key', '텔레그램 telegram', 'read_messages:r:메시지 읽기 send_message:d:메시지 전송'],
  ['whatsapp', 'WhatsApp', 'messenger', ['windows', 'android'], 'oauth', '왓츠앱 whatsapp', 'send_message:d:메시지 전송'],
  ['line', 'LINE', 'messenger', ['windows', 'android'], 'oauth', '라인 line', 'send_message:d:메시지 전송'],
  ['messenger', 'Messenger', 'messenger', ALL, 'oauth', '메신저 페이스북메신저 messenger', 'send_message:d:메시지 전송'],
  ['naver-cafe', '네이버 카페', 'messenger', WA, 'oauth', '네이버카페 카페', 'read_posts:r:글 읽기 write_post:d:글 게시'],
  // Content
  ['youtube', 'YouTube', 'content', ALL, 'api_key', '유튜브 youtube 영상 동영상', 'search_videos:r:영상 검색 play:w:재생'],
  ['youtube-music', 'YouTube Music', 'content', ALL, 'oauth', '유튜브뮤직 음악 노래', 'search_music:r:음악 검색 play:w:재생'],
  ['spotify', 'Spotify', 'content', ALL, 'oauth', '스포티파이 spotify 음악 노래', 'search_music:r:음악 검색 play:w:재생 pause:w:일시정지'],
  ['netflix', 'Netflix', 'content', ALL, 'none', '넷플릭스 netflix', 'open:w:앱 열기'],
  ['twitch', 'Twitch', 'content', ALL, 'oauth', '트위치 twitch 방송', 'list_live:r:방송 조회'],
  ['instagram', 'Instagram', 'content', WA, 'oauth', '인스타 인스타그램 instagram', 'read_feed:r:피드 보기 post:d:게시'],
  ['reddit', 'Reddit', 'content', W, 'oauth', '레딧 reddit', 'search_posts:r:글 검색 post:d:글 게시'],
  ['naver-blog', '네이버 블로그', 'content', WA, 'oauth', '네이버블로그 블로그', 'search_posts:r:글 검색 write_post:d:글 게시'],
  // Productivity and development
  ['github', 'GitHub', 'productivity', W, 'oauth', '깃허브 github 깃 저장소 이슈 pr', 'list_issues:r:이슈 조회 create_issue:w:이슈 생성 comment:d:댓글 작성'],
  ['gitlab', 'GitLab', 'productivity', W, 'oauth', '깃랩 gitlab', 'list_issues:r:이슈 조회 create_issue:w:이슈 생성'],
  ['notion', 'Notion', 'productivity', ALL, 'oauth', '노션 notion', 'search_pages:r:페이지 검색 create_page:w:페이지 작성'],
  ['trello', 'Trello', 'productivity', W, 'oauth', '트렐로 trello 보드 카드', 'list_cards:r:카드 조회 create_card:w:카드 생성'],
  ['monday', 'monday.com', 'productivity', W, 'oauth', '먼데이 monday', 'list_items:r:항목 조회 create_item:w:항목 생성'],
  ['jira', 'Jira', 'productivity', W, 'oauth', '지라 jira', 'list_issues:r:이슈 조회 create_issue:w:이슈 생성'],
  ['vscode', 'VS Code', 'productivity', WIN, 'local_agent', '비주얼스튜디오코드 vscode 코드에디터', 'open_folder:w:폴더 열기'],
  ['docker', 'Docker', 'productivity', WIN, 'local_agent', '도커 docker 컨테이너', 'list_containers:r:컨테이너 조회 start_container:d:컨테이너 시작'],
  ['figma', 'Figma', 'productivity', W, 'oauth', '피그마 figma 디자인', 'list_files:r:파일 조회'],
  ['obsidian', 'Obsidian', 'productivity', ['windows', 'android'], 'local_agent', '옵시디언 obsidian 노트', 'search_notes:r:노트 검색 create_note:w:노트 작성'],
  // Naver
  ['naver-search', '네이버 검색', 'naver', W, 'api_key', '네이버검색 네이버 검색', 'search:r:검색'],
  ['naver-news', '네이버 뉴스', 'naver', W, 'api_key', '네이버뉴스 뉴스 기사', 'search_news:r:뉴스 검색'],
  ['naver-map', '네이버 지도', 'naver', WA, 'api_key', '네이버지도 지도 길찾기', 'search_place:r:장소 검색 directions:r:길찾기'],
  ['naver-mail', '네이버 메일', 'naver', WA, 'oauth', '네이버메일 메일', 'read_mail:r:메일 읽기 send_mail:d:메일 발송'],
  ['naver-calendar', '네이버 캘린더', 'naver', WA, 'oauth', '네이버캘린더 일정', 'create_event:w:일정 등록'],
  ['naver-mybox', '네이버 MYBOX', 'naver', WA, 'oauth', '마이박스 mybox 네이버클라우드', 'search_files:r:파일 검색 upload_file:d:파일 업로드'],
  ['naver-shopping', '네이버 쇼핑', 'naver', W, 'api_key', '네이버쇼핑 쇼핑 최저가 상품', 'search_products:r:상품 검색'],
  ['naver-datalab', '네이버 데이터랩', 'naver', W, 'api_key', '데이터랩 검색어트렌드 트렌드', 'search_trend:r:검색어 트렌드'],
  // Windows (through the local agent; see localAgent.ts)
  ['win-notepad', '메모장', 'windows', WIN, 'local_agent', '메모장 notepad', 'open:w:실행 type_text:w:텍스트 입력 save:w:저장 close:w:종료'],
  ['win-calculator', '계산기', 'windows', WIN, 'local_agent', '계산기 calculator', 'open:w:실행 close:w:종료'],
  ['win-explorer', '파일 탐색기', 'windows', WIN, 'local_agent', '탐색기 파일탐색기 폴더 파일', 'search_files:r:파일 검색 open_folder:w:폴더 열기 create_file:w:파일 생성 move_file:w:파일 이동 delete_file:d:파일 삭제'],
  ['win-paint', '그림판', 'windows', WIN, 'local_agent', '그림판 paint', 'open:w:실행 close:w:종료'],
  ['win-browser', '브라우저', 'windows', WIN, 'local_agent', '브라우저 크롬 엣지 웹사이트 인터넷', 'open_url:w:주소 열기'],
  ['win-powershell', 'PowerShell', 'windows', WIN, 'local_agent', '파워쉘 powershell 터미널', 'run_command:d:명령 실행'],
  ['win-cmd', 'CMD', 'windows', WIN, 'local_agent', 'cmd 명령프롬프트', 'run_command:d:명령 실행'],
  ['win-taskmgr', '작업 관리자', 'windows', WIN, 'local_agent', '작업관리자 프로세스', 'list_processes:r:프로세스 조회 kill_process:d:프로세스 종료'],
  ['win-settings', 'Windows 설정', 'windows', WIN, 'local_agent', '윈도우설정 설정 볼륨 밝기', 'open:w:설정 열기 set_volume:w:볼륨 조절'],
  ['win-printer', '프린터', 'windows', WIN, 'local_agent', '프린터 인쇄 출력', 'list_printers:r:프린터 조회 print:d:인쇄'],
  ['win-bluetooth', 'Bluetooth', 'windows', WIN, 'local_agent', '블루투스 bluetooth', 'status:r:상태 조회 toggle:w:켜기/끄기'],
  ['win-wifi', 'Wi-Fi', 'windows', WIN, 'local_agent', '와이파이 wifi 무선 인터넷', 'status:r:상태 조회 toggle:w:켜기/끄기'],
  ['win-apps', '설치된 프로그램', 'windows', WIN, 'local_agent', '프로그램 앱 실행 창', 'list_apps:r:설치 앱 조회 open:w:실행 close:w:종료 focus_window:w:창 활성화'],
  ['win-input', '키보드·마우스', 'windows', WIN, 'local_agent', '키보드 마우스 클릭 입력', 'type_text:w:키보드 입력 click:w:마우스 클릭'],
  // Android (through a future Android agent)
  ['android-phone', '전화', 'android', AND, 'local_agent', '전화 통화 콜', 'call:d:전화 걸기'],
  ['android-sms', '문자', 'android', AND, 'local_agent', '문자 sms 메시지', 'read_sms:r:문자 읽기 send_sms:d:문자 발송'],
  ['android-contacts', '연락처', 'android', AND, 'local_agent', '연락처 주소록 전화번호', 'search_contacts:r:연락처 검색'],
  ['android-notifications', '알림', 'android', AND, 'local_agent', '알림 notification', 'list_notifications:r:알림 조회'],
  ['android-camera', '카메라', 'android', AND, 'local_agent', '카메라 사진 촬영', 'take_photo:w:사진 촬영'],
  ['android-gallery', '갤러리', 'android', AND, 'local_agent', '갤러리 사진 앨범', 'search_photos:r:사진 검색 share_photo:d:사진 공유'],
  ['android-maps', '지도', 'android', AND, 'local_agent', '내위치 현재위치 내비', 'current_location:r:현재 위치'],
  ['android-apps', '설치 앱', 'android', AND, 'local_agent', '휴대폰앱 폰앱', 'list_apps:r:앱 조회 open:w:앱 실행'],
  ['android-smarthome', '스마트홈', 'android', AND, 'local_agent', '스마트홈 조명 전등 에어컨 iot', 'list_devices:r:기기 조회 control:w:기기 제어'],
  ['android-bluetooth', 'Bluetooth (휴대폰)', 'android', AND, 'local_agent', '휴대폰블루투스', 'toggle:w:켜기/끄기'],
]

const RISK: Record<string, Risk> = { r: 'read', w: 'write', d: 'dangerous' }

export function parseCaps(spec: string): Capability[] {
  return spec
    .trim()
    .split(/\s+(?=[a-z_]+:[rwd]:)/)
    .map((part) => {
      const [name, r, ...label] = part.split(':')
      const risk = RISK[r]
      if (!name || !risk) throw new Error(`bad capability spec: ${part}`)
      return { name, label: label.join(':').trim() || name, risk, scope: risk, needsApproval: risk === 'dangerous' }
    })
}

/** A listed-only connector: honest about not being implemented. */
export function plannedConnector(info: ConnectorInfo): AppConnector {
  return {
    info,
    async execute() {
      return { ok: false, error: `${info.name} 연결은 아직 지원하지 않습니다 (후속 단계 예정).`, code: 'not_supported' }
    },
  }
}

export function catalogConnectors(): AppConnector[] {
  return ENTRIES.map(([id, name, category, platforms, auth, keywords, caps]) =>
    plannedConnector({ id, name, category, platforms, auth, mode: 'planned', keywords: keywords.split(/\s+/), capabilities: parseCaps(caps) }),
  )
}
