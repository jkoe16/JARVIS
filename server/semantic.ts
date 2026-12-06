/**
 * Local Korean meaning-based relevance (no external embedding API, no DB change).
 * Combines: concept/synonym groups, character-bigram similarity, keyword overlap,
 * and question-intent hints (e.g. "전에 정한 것" -> decisions, "진행 중인 작업" -> tasks/projects).
 */

/** Concept groups: words in one group mean roughly the same thing for memory search. */
const CONCEPTS: Record<string, string[]> = {
  coffee: ['커피', '아메리카노', '라떼', '카페라떼', '에스프레소', '카푸치노', '콜드브루', '카페인', '원두', '카페'],
  drink: ['음료', '마실', '마시', '차 한잔', '녹차', '홍차', '주스', '술', '맥주', '와인'],
  car: ['자동차', '차량', '승용차', '자가용', '운전', '드라이브', '테슬라', '현대차', '기아', 'suv', '전기차', '주차'],
  game: ['게임', '게임 개발', '게임 프로젝트', '유니티', 'unity', '언리얼', 'unreal', '인디게임', '플레이어', '레벨 디자인'],
  decision: ['결정', '정한', '정했', '정하', '합의', '결론', '방침', '확정', '선택했', '고르기로', '하기로'],
  ongoing: ['진행', '진행 중', '하고 있', '작업', '현재 프로젝트', '진척', '진도', '상황', '이어서', '다음 단계', '할 일', '해야'],
  project: ['프로젝트', '개발', '만들', '구축', '기능', '버전', '웹사이트', '서비스'],
  schedule: ['일정', '스케줄', '약속', '미팅', '회의', '마감', '데드라인', '예약', '캘린더', '언제'],
  food: ['음식', '메뉴', '식사', '밥', '점심', '저녁', '아침', '요리', '맛집', '좋아하는 음식', '알레르기'],
  name: ['이름', '성함', '호칭', '불러', '닉네임', '별명'],
  family: ['가족', '부모님', '엄마', '어머니', '아빠', '아버지', '동생', '누나', '언니', '오빠', '아내', '남편', '와이프', '자녀', '아들', '딸'],
  pet: ['반려동물', '고양이', '강아지', '반려견', '반려묘', '펫', '애완'],
  job: ['직업', '회사', '직장', '업무', '출근', '퇴근', '동료', '팀장', '상사', '연봉', '이직'],
  home: ['사는 곳', '거주', '주소', '동네', '이사', '자취'],
  birthday: ['생일', '생년월일', '기념일', '나이', '태어'],
  hobby: ['취미', '여가', '좋아하는 것', '관심사', '즐겨'],
  deploy: ['배포', '호스팅', '서버', 'render', '렌더', 'vercel', '도메인', '배포했'],
  database: ['데이터베이스', 'db', 'supabase', '수파베이스', '테이블', 'sql', '저장소'],
  ai: ['ai', '인공지능', '모델', 'groq', 'gemini', '제미나이', '그록', 'llm', '챗봇', 'claude', 'api 키'],
  study: ['공부', '학습', '시험', '자격증', '강의', '수업', '학교'],
  exercise: ['운동', '헬스', '러닝', '달리기', '조깅', '요가', '수영', '등산', '산책'],
  travel: ['여행', '휴가', '출장', '비행기', '항공', '호텔', '숙소'],
  money: ['돈', '예산', '비용', '가격', '요금', '무료', '유료', '결제', '지출', '저축'],
  health: ['건강', '병원', '진료', '아프', '컨디션', '수면'],
  preference: ['좋아하', '선호', '싫어하', '취향', '좋아해', '즐겨'],
  music: ['음악', '노래', '가수', '플레이리스트', '앨범', '콘서트'],
}

/** Question intent -> memory types that answer it. */
const INTENT_TYPES: [RegExp, string[]][] = [
  [/진행|하고 있|작업|이어서|다음 단계|할 일|해야|현재 프로젝트|어디까지/, ['task', 'project']],
  [/정한|정했|결정|합의|결론|하기로|방침/, ['fact', 'project', 'task']],
  [/좋아하|싫어하|선호|취향|즐겨/, ['preference']],
  [/이름|나이|생일|가족|직업|사는|어디 살/, ['profile']],
]

const PARTICLES = /(에서|으로|이랑|하고|까지|부터|이야|이에요|예요|이었|였|은|는|이|가|을|를|에|로|와|과|도|의|야|요)$/

function normalize(text: string) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function tokens(text: string): string[] {
  return normalize(text)
    .split(/[^0-9a-z가-힣]+/)
    .map((w) => w.replace(PARTICLES, ''))
    .filter((w) => w.length >= 2)
}

/** Concept ids mentioned in a text (substring match, so "아메리카노를" -> coffee). */
export function concepts(text: string): Set<string> {
  const t = normalize(text)
  const found = new Set<string>()
  for (const [id, words] of Object.entries(CONCEPTS)) if (words.some((w) => t.includes(w))) found.add(id)
  return found
}

function bigrams(text: string): Set<string> {
  const s = normalize(text).replace(/[^0-9a-z가-힣]/g, '')
  const out = new Set<string>()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

function overlap(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let n = 0
  for (const x of a) if (b.has(x)) n++
  return n / Math.min(a.size, b.size)
}

// Generic concepts that alone are weak evidence (almost every memory mentions them).
const WEAK = new Set(['preference', 'project', 'ongoing'])

export type Query = { text: string; tokens: string[]; concepts: Set<string>; bigrams: Set<string>; intentTypes: Set<string> }

export function analyze(text: string): Query {
  const intentTypes = new Set<string>()
  for (const [re, types] of INTENT_TYPES) if (re.test(text)) types.forEach((t) => intentTypes.add(t))
  return { text, tokens: tokens(text), concepts: concepts(text), bigrams: bigrams(text), intentTypes }
}

/**
 * Relevance 0..1 of a memory to the question.
 * dbScore: trigram score from the database search (0 if not returned).
 */
export function relevance(q: Query, content: string, type: string, dbScore = 0): number {
  const mc = concepts(content)
  let strong = 0
  let weak = 0
  for (const c of q.concepts) if (mc.has(c)) (WEAK.has(c) ? weak++ : strong++)
  const conceptScore = Math.min(1, strong * 0.6 + weak * 0.15)
  const text = normalize(content)
  const kw = q.tokens.length ? q.tokens.filter((t) => text.includes(t)).length / q.tokens.length : 0
  const chars = overlap(q.bigrams, bigrams(content))
  const intent = q.intentTypes.has(type) ? 0.15 : 0
  return Math.min(1, Math.max(dbScore, conceptScore, kw * 0.8, chars * 0.5) + intent * (conceptScore + kw > 0 ? 1 : 0.5))
}

/** Search terms for past-message search: key words plus a few synonyms of the question's concepts. */
export function searchTerms(q: Query, max = 5): string[] {
  const terms = [...new Set(q.tokens)].sort((a, b) => b.length - a.length).slice(0, 3)
  for (const c of q.concepts) {
    if (WEAK.has(c)) continue
    for (const w of CONCEPTS[c].slice(0, 3)) if (!terms.includes(w) && w.length >= 2) terms.push(w)
  }
  return terms.slice(0, max)
}
