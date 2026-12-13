import type { Forecast } from './weather.js'

/**
 * Second weather source, used when Open-Meteo fails (its free limit is counted per address, and the Render address is shared).
 * MET Norway Locationforecast 2.0: free, no key, CC BY 4.0. Asks callers to identify the app and to keep answers for a while.
 * It gives an amount of rain, not a chance of rain, and starts now: today's high and low cover only the rest of the day.
 */
const API = 'https://api.met.no/weatherapi/locationforecast/2.0/complete'
const KEEP_MS = 15 * 60_000
const KST = 9 * 3600_000

type Period = { summary?: { symbol_code?: string }; details?: { precipitation_amount?: number } }
type Entry = { time: string; data: { instant: { details: { air_temperature?: number; apparent_air_temperature?: number } }; next_1_hours?: Period; next_6_hours?: Period } }

/** MET symbol ("lightrainshowers_day") -> WMO weather code, as Open-Meteo uses. */
function wmo(symbol = ''): number | undefined {
  const s = symbol.replace(/_.*/, '')
  if (!s) return undefined
  if (s.includes('thunder')) return 95
  const level = s.startsWith('light') ? 0 : s.startsWith('heavy') ? 2 : 1
  if (s.includes('sleet')) return 66
  if (s.includes('snow')) return [71, 73, 75][level]
  if (s.includes('rainshowers')) return [80, 81, 82][level]
  if (s.includes('rain')) return [61, 63, 65][level]
  return ({ clearsky: 0, fair: 1, partlycloudy: 2, cloudy: 3, fog: 45 } as Record<string, number>)[s]
}

export function backupForecast(fetchFn: typeof fetch) {
  const kept = new Map<string, { at: number; forecast: Forecast }>()
  return async (lat: unknown, lon: unknown): Promise<Forecast> => {
    const key = `${Number(lat).toFixed(3)},${Number(lon).toFixed(3)}`
    const hit = kept.get(key)
    if (hit && Date.now() - hit.at < KEEP_MS) return hit.forecast
    const [la, lo] = key.split(',')
    const res = await fetchFn(`${API}?lat=${la}&lon=${lo}`, { headers: { 'User-Agent': 'JARVIS-personal-assistant/1.0' }, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`MET Norway ${res.status}`)
    const entries = ((await res.json()) as { properties?: { timeseries?: Entry[] } }).properties?.timeseries ?? []
    const days = new Map<string, { temps: number[]; mm: number; wettest: number; noon: number; code?: number }>()
    for (const e of entries) {
      const local = new Date(Date.parse(e.time) + KST).toISOString()
      const day = days.get(local.slice(0, 10)) ?? { temps: [], mm: 0, wettest: 0, noon: 24 }
      days.set(local.slice(0, 10), day)
      const t = e.data.instant.details.air_temperature
      if (typeof t === 'number') day.temps.push(t)
      const p = e.data.next_1_hours ?? e.data.next_6_hours
      const mm = p?.details?.precipitation_amount ?? 0
      const fromNoon = Math.abs(Number(local.slice(11, 13)) - 12)
      day.mm += mm
      // The day's sky: its wettest period, or the one nearest noon on a dry day.
      if (mm > day.wettest || (!day.wettest && fromNoon < day.noon)) day.code = wmo(p?.summary?.symbol_code)
      day.wettest = Math.max(day.wettest, mm)
      day.noon = Math.min(day.noon, fromNoon)
    }
    const list = [...days].filter(([, d]) => d.temps.length)
    const first = entries[0]?.data
    const forecast: Forecast = {
      fromNow: true,
      current: first && { temperature_2m: first.instant.details.air_temperature, apparent_temperature: first.instant.details.apparent_air_temperature, weather_code: wmo((first.next_1_hours ?? first.next_6_hours)?.summary?.symbol_code) },
      daily: {
        time: list.map(([d]) => d),
        weather_code: list.map(([, d]) => d.code as number),
        temperature_2m_max: list.map(([, d]) => Math.max(...d.temps)),
        temperature_2m_min: list.map(([, d]) => Math.min(...d.temps)),
        precipitation_sum: list.map(([, d]) => d.mm),
      },
    }
    kept.set(key, { at: Date.now(), forecast })
    if (kept.size > 50) kept.delete(kept.keys().next().value!)
    return forecast
  }
}
