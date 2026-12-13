import type { Tool } from './actions.js'
import { backupForecast } from './weatherBackup.js'

/**
 * Weather (Open-Meteo: free for non-commercial use, no API key; MET Norway when it fails). Read only.
 *   get_weather {place?, date?} -> now (today) or the day's forecast: sky, temperatures, chance of rain,
 *   and fine dust (PM10 / PM2.5, CAMS model forecast ~45 km, graded by the Korean forecast scale).
 * Places: a built-in table of Korean cities first (Korean names may not match the geocoder),
 * then the Open-Meteo geocoder. Default place: WEATHER_PLACE env, else 서울.
 */
const FORECAST = 'https://api.open-meteo.com/v1/forecast'
const AIR = 'https://air-quality-api.open-meteo.com/v1/air-quality'
const GEOCODE = 'https://geocoding-api.open-meteo.com/v1/search'
const KST = 9 * 3600_000
const DAYS = 7
const WEEK = ['일', '월', '화', '수', '목', '금', '토']

type Place = { name: string; lat: number; lon: number }

const CITIES: Record<string, [number, number]> = {
  서울: [37.5665, 126.978], 부산: [35.1796, 129.0756], 인천: [37.4563, 126.7052], 대구: [35.8714, 128.6014],
  대전: [36.3504, 127.3845], 광주: [35.1595, 126.8526], 울산: [35.5384, 129.3114], 세종: [36.48, 127.289],
  수원: [37.2636, 127.0286], 성남: [37.42, 127.1267], 고양: [37.6584, 126.832], 용인: [37.2411, 127.1776],
  창원: [35.228, 128.6811], 청주: [36.6424, 127.489], 전주: [35.8242, 127.148], 천안: [36.8151, 127.1139],
  포항: [36.019, 129.3435], 제주: [33.4996, 126.5312], 서귀포: [33.2541, 126.56], 춘천: [37.8813, 127.7298],
  강릉: [37.7519, 128.8761], 원주: [37.3422, 127.9202], 여수: [34.7604, 127.6622], 목포: [34.8118, 126.3922],
  순천: [34.9506, 127.4872], 안동: [36.5684, 128.7294], 경주: [35.8562, 129.2247], 김해: [35.2285, 128.8894],
  평택: [36.9921, 127.1129], 속초: [38.207, 128.5918],
}

const SKY: Record<number, string> = {
  0: '맑음', 1: '대체로 맑음', 2: '구름 조금', 3: '흐림', 45: '안개', 48: '안개',
  51: '약한 이슬비', 53: '이슬비', 55: '강한 이슬비', 56: '어는 이슬비', 57: '어는 이슬비',
  61: '약한 비', 63: '비', 65: '강한 비', 66: '어는 비', 67: '어는 비',
  71: '약한 눈', 73: '눈', 75: '많은 눈', 77: '싸락눈', 80: '약한 소나기', 81: '소나기', 82: '강한 소나기',
  85: '약한 눈보라', 86: '강한 눈보라', 95: '뇌우', 96: '뇌우와 우박', 99: '강한 뇌우와 우박',
}
export const skyKo = (code: unknown) => SKY[Number(code)] ?? '알 수 없음'

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
/** "서울시", "서울특별시", "부산광역시" -> table key. */
const cityKey = (s: string) => s.replace(/\s+/g, '').replace(/(특별자치시|특별자치도|특별시|광역시|시|군)$/, '')
const round = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : null)

function seoulDate(now: Date, plusDays = 0): string {
  return new Date(now.getTime() + KST + plusDays * 86_400_000).toISOString().slice(0, 10)
}
function dateLabel(date: string, now: Date): string {
  const d = new Date(`${date}T00:00:00Z`)
  const base = `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEK[d.getUTCDay()]})`
  return date === seoulDate(now) ? `오늘 ${base}` : date === seoulDate(now, 1) ? `내일 ${base}` : base
}

async function getJson<T>(fetchFn: typeof fetch, url: string): Promise<T> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000) })
  if (res.status === 429) throw new Error('날씨 서비스 호출 한도를 넘었습니다. 잠시 후 다시 시도하세요.')
  if (!res.ok) throw new Error(`날씨 정보를 가져오지 못했습니다 (${res.status}).`)
  return (await res.json()) as T
}

export async function findPlace(fetchFn: typeof fetch, name: string): Promise<Place | { error: string }> {
  const key = cityKey(name)
  if (CITIES[key]) return { name: key, lat: CITIES[key][0], lon: CITIES[key][1] }
  if (key.length < 2) return { error: '지역 이름을 두 글자 이상으로 알려 주세요.' }
  type Geo = { results?: { name: string; latitude: number; longitude: number; country_code?: string; admin1?: string }[] }
  const q = (extra: string) => `${GEOCODE}?${new URLSearchParams({ name: name.trim(), count: '5', language: 'ko', format: 'json' })}${extra}`
  // Korea first, then anywhere ("도쿄", "파리").
  const kr = await getJson<Geo>(fetchFn, q('&countryCode=KR'))
  const hit = kr.results?.[0] ?? (await getJson<Geo>(fetchFn, q(''))).results?.[0]
  if (!hit) return { error: `'${name}' 지역을 찾을 수 없습니다. 시·군 이름으로 다시 말해 주세요.` }
  const where = hit.country_code && hit.country_code !== 'KR' ? `${hit.name}(${hit.country_code})` : hit.name
  return { name: where, lat: hit.latitude, lon: hit.longitude }
}

/** Korean forecast grades (㎍/㎥, daily average): PM10 30/80/150, PM2.5 15/35/75. */
const GRADES = ['좋음', '보통', '나쁨', '매우나쁨'] as const
export function dustGrade(pm10: number | null, pm25: number | null): (typeof GRADES)[number] | null {
  const g10 = pm10 === null ? -1 : pm10 <= 30 ? 0 : pm10 <= 80 ? 1 : pm10 <= 150 ? 2 : 3
  const g25 = pm25 === null ? -1 : pm25 <= 15 ? 0 : pm25 <= 35 ? 1 : pm25 <= 75 ? 2 : 3
  const g = Math.max(g10, g25) // the worse of the two, as Korean forecasts announce
  return g < 0 ? null : GRADES[g]
}

type Air = { current?: { pm10?: number; pm2_5?: number }; hourly?: { time?: string[]; pm10?: (number | null)[]; pm2_5?: (number | null)[] } }

/** Fine dust for the day: now for today, the day's average otherwise. Null when there is no data (it never breaks the weather). */
async function dustFor(fetchFn: typeof fetch, lat: unknown, lon: unknown, date: string, today: boolean) {
  try {
    const params = new URLSearchParams({ latitude: String(lat), longitude: String(lon), current: 'pm10,pm2_5', hourly: 'pm10,pm2_5', timezone: 'Asia/Seoul', forecast_days: String(DAYS) })
    const a = await getJson<Air>(fetchFn, `${AIR}?${params}`)
    const avg = (list?: (number | null)[]) => {
      const vals = (a.hourly?.time ?? []).flatMap((t, i) => (t.startsWith(date) && typeof list?.[i] === 'number' ? [list[i] as number] : []))
      return vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null
    }
    const pm10 = round(today ? a.current?.pm10 ?? avg(a.hourly?.pm10) : avg(a.hourly?.pm10))
    const pm25 = round(today ? a.current?.pm2_5 ?? avg(a.hourly?.pm2_5) : avg(a.hourly?.pm2_5))
    const grade = dustGrade(pm10, pm25)
    return grade ? { pm10, pm25, grade } : null
  } catch {
    return null
  }
}

export type Forecast = {
  /** The forecast starts now (MET Norway), so today's high and low leave out the hours already gone. */
  fromNow?: boolean
  current?: { temperature_2m?: number; apparent_temperature?: number; weather_code?: number }
  daily?: { time?: string[]; weather_code?: number[]; temperature_2m_max?: number[]; temperature_2m_min?: number[]; precipitation_probability_max?: number[]; precipitation_sum?: number[] }
}

export function weatherTools(opts: { fetchFn?: typeof fetch; now?: () => Date; defaultPlace?: string } = {}): Tool[] {
  const fetchFn = opts.fetchFn ?? fetch
  const now = opts.now ?? (() => new Date())
  const backup = backupForecast(fetchFn)
  const forecast = (url: string, lat: unknown, lon: unknown) =>
    getJson<Forecast>(fetchFn, url).catch((err) =>
      backup(lat, lon).catch((second) => {
        console.error('[weather] backup failed:', second instanceof Error ? second.message : second)
        throw err
      }),
    )
  const defaultPlace = () => opts.defaultPlace ?? (process.env.WEATHER_PLACE || '서울')
  return [
    {
      name: 'get_weather',
      label: '날씨 조회',
      risk: 'read',
      spec: `get_weather {"place": "지역 (선택, 기본 ${defaultPlace()})", "date": "YYYY-MM-DD (선택, 오늘부터 ${DAYS}일 안, 기본 오늘)"} — 날씨, 기온, 비 올 확률, 미세먼지`,
      async check(_ctx, args) {
        const placeName = str(args.place, 40) || defaultPlace()
        const date = str(args.date, 10) || seoulDate(now())
        const last = seoulDate(now(), DAYS - 1)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { ok: false, error: `날짜 형식이 올바르지 않습니다: ${date}` }
        if (date < seoulDate(now())) return { ok: false, error: '지난 날짜의 날씨는 알려 드릴 수 없습니다.' }
        if (date > last) return { ok: false, error: `날씨 예보는 ${DAYS}일 뒤(${last})까지만 알 수 있습니다.` }
        let place: Place | { error: string }
        try {
          place = await findPlace(fetchFn, placeName)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : '지역을 찾지 못했습니다.' }
        }
        if ('error' in place) return { ok: false, error: place.error }
        return { ok: true, args: { place: place.name, lat: place.lat, lon: place.lon, date }, description: `${place.name} ${dateLabel(date, now())} 날씨 조회` }
      },
      async run(_ctx, args) {
        const date = String(args.date)
        const params = new URLSearchParams({
          latitude: String(args.lat),
          longitude: String(args.lon),
          current: 'temperature_2m,apparent_temperature,weather_code',
          daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
          timezone: 'Asia/Seoul',
          forecast_days: String(DAYS),
        })
        const today = date === seoulDate(now())
        const [f, dust] = await Promise.all([forecast(`${FORECAST}?${params}`, args.lat, args.lon), dustFor(fetchFn, args.lat, args.lon, date, today)])
        const i = f.daily?.time?.indexOf(date) ?? -1
        if (i < 0) throw new Error('해당 날짜의 예보가 없습니다.')
        const d = f.daily!
        const hi = round(d.temperature_2m_max?.[i])
        const lo = round(d.temperature_2m_min?.[i])
        const rain = round(d.precipitation_probability_max?.[i])
        const mm = round(d.precipitation_sum?.[i])
        const parts: string[] = []
        if (today && f.current) {
          const t = round(f.current.temperature_2m)
          const feel = round(f.current.apparent_temperature)
          parts.push(`지금 ${skyKo(f.current.weather_code)}, ${t}도${feel !== null && t !== null && Math.abs(feel - t) >= 3 ? ` (체감 ${feel}도)` : ''}`)
        } else parts.push(skyKo(d.weather_code?.[i]))
        if (hi !== null && lo !== null) parts.push(`${today && f.fromNow ? '남은 시간 ' : ''}최고 ${hi}도, 최저 ${lo}도`)
        if (rain !== null) parts.push(`비 올 확률 ${rain}%`)
        if (mm) parts.push(`예상 강수량 ${mm}mm`)
        if (dust) {
          const nums = [dust.pm10 !== null ? `미세 ${dust.pm10}` : '', dust.pm25 !== null ? `초미세 ${dust.pm25}` : ''].filter(Boolean).join(', ')
          parts.push(`미세먼지 ${dust.grade}${nums ? ` (${nums})` : ''}`)
        }
        const tips = [(rain !== null && rain >= 50) || mm ? '우산을 챙기세요.' : '', dust && (dust.grade === '나쁨' || dust.grade === '매우나쁨') ? '마스크를 챙기세요.' : '']
        const tip = tips.filter(Boolean).map((t) => ` ${t}`).join('')
        return {
          summary: `${args.place} ${dateLabel(date, now())}: ${parts.join(', ')}.${tip}`,
          changed: false,
          data: { place: args.place, date, sky: skyKo(today && f.current ? f.current.weather_code : d.weather_code?.[i]), high: hi, low: lo, rain, dust },
        }
      },
    },
  ]
}
