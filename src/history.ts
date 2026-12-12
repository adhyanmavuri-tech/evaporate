/**
 * The weather of the past days (and the forecast hours after "now") for one airport, as one hourly series.
 *
 * No single service is needed, so an outage of one does not blank the ground:
 *  1. The airport's own reports (METARs) from the US Aviation Weather Center (aviationweather.gov, worldwide, the
 *     official service pilots use): temperature, dew point, wind, cloud, present weather and the rain gauge.
 *  2. The same reports from the Iowa State archive (asos.py), asked only when the first does not answer.
 *  3. Open-Meteo (a weather model, not a gauge), an extra: sunshine and the forecast hours. Without it, cloud comes
 *     from the reports and sunshine from the sun's height.
 * Where a rain gauge reports (American airports), it decides how much rain fell. Elsewhere the reports decide whether
 * it rained and how hard (drizzle, light, moderate, heavy), sized by the model where it agrees. With a cache, the last
 * good answers are kept and used when a service does not answer.
 *
 * Nothing here fetches by itself: `loadHistory` takes the fetch function as an argument, so tests run on recorded
 * answers and the same code can run inside the sim's own browser later.
 */

import type { AirportRef, HourRecord } from './types.ts'
import { DAY_MS, HOUR_MS, ceilToHour, floorToHour } from './time.ts'
import { solarFallbackWm2 } from './physics.ts'
import { hasSolidWx, SNOW_CONFIG } from './snow.ts'

export { hasSolidWx }

/** Fetches a web address and returns the text of the answer. Throws a plain-words Error when it cannot. */
export type FetchText = (url: string) => Promise<string>

// ------------------------------------------------------------------------------------------------ airport reports

/** One airport report, already in metric units. */
export interface MetarObs {
  /** When the report was made, ms. */
  t: number
  tempC: number | null
  dewC: number | null
  /** Wind speed, m per s. */
  windMs: number | null
  /** Rain over the last hour from the gauge, mm. null = no amount in the report. A trace counts as 0.05 mm. */
  rainMm: number | null
  /** True when the gauge said "trace". */
  trace: boolean
  /** Present-weather codes such as "-RA BR", empty when none. */
  wx: string
  /** Cloud cover 0 to 1 seen by the airport, null or missing when the report does not say. */
  cloud?: number | null
  /** An automatic station's report (it may not be able to see rain at all). */
  auto?: boolean
}

/** Cloud cover 0 to 1 for the codes in a report. */
const SKY: Record<string, number> = { CLR: 0, SKC: 0, NSC: 0, NCD: 0, CAVOK: 0, FEW: 0.2, SCT: 0.4, BKN: 0.75, OVC: 1, OVX: 1, VV: 1 }
const skyCover = (codes: readonly (string | undefined)[]): number | null => {
  const v = codes.map((c) => (c === undefined ? undefined : SKY[c.trim().toUpperCase()])).filter((x): x is number => x !== undefined)
  return v.length ? Math.max(...v) : null
}

/**
 * How hard a present-weather code says it is raining, mm per hour: drizzle, light, moderate, heavy, or "recent" rain
 * that has just stopped (RE). Weather only in the vicinity (VC) does not count. Estimates, checked against the SFO
 * gauge for the week of 14 to 23 November 2026.
 */
export function wxRainMmH(wx: string): number {
  let most = 0
  for (const token of wx.split(/\s+/)) {
    if (!token || token.startsWith('VC')) continue
    const recent = token.startsWith('RE')
    const body = recent ? token.slice(2) : token
    const light = body.startsWith('-')
    const heavy = body.startsWith('+')
    const code = body.replace(/^[+-]/, '')
    if (/(RA|UP|GR|GS)/.test(code)) most = Math.max(most, recent ? 0.5 : heavy ? 10 : light ? 1 : 4)
    else if (code.includes('DZ')) most = Math.max(most, recent ? 0.2 : heavy ? 0.5 : light ? 0.1 : 0.25)
  }
  return most
}

// ------------------------------------------------------------------------------------ the official airport reports

/** The Aviation Weather Center address: the reports of the `hours` before `endMs` (at most 400 come back). */
export function awcUrl(icao: string, endMs: number, hours: number): string {
  const end = new Date(endMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(icao.toUpperCase())}&format=json&hours=${Math.ceil(hours)}&date=${encodeURIComponent(end)}`
}

/** Reads the Aviation Weather Center answer (empty when it has nothing). Throws a plain-words Error when it is not data. */
export function parseAwcJson(text: string): MetarObs[] {
  if (text.trim() === '') return []
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error('The official airport reports (aviationweather.gov) did not answer with data.')
  }
  if (!Array.isArray(j)) throw new Error('The official airport reports (aviationweather.gov) did not answer with a list of reports.')
  const obs: MetarObs[] = []
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  for (const r of j as Record<string, unknown>[]) {
    const t = num(r.obsTime)
    if (t === null) continue
    const raw = typeof r.rawOb === 'string' ? r.rawOb : ''
    // the hourly gauge amount is the P group in the remarks, in hundredths of an inch; P0000 is a trace
    const gauge = /\sRMK\s.*?\sP(\d{4})(\s|$)/.exec(raw)
    const inches = gauge ? Number(gauge[1]) / 100 : num(r.precip)
    const trace = gauge ? Number(gauge[1]) === 0 : inches !== null && inches > 0 && inches < 0.006
    const clouds = Array.isArray(r.clouds) ? (r.clouds as { cover?: string }[]).map((c) => c.cover) : []
    const wind = num(r.wspd)
    // rain that stopped since the last report is written as RE... groups (RERA, RETSRA); the weather text leaves them out
    const recent = (raw.split(' RMK ')[0] ?? '').match(/(?<=\s)RE(?:RA|DZ|SN|SG|PL|GR|GS|UP|TS|SH|FZ|BL|DS|SS|SQ|FC|VA)+(?=\s|=|$)/g) ?? []
    obs.push({
      t: t * 1000,
      tempC: num(r.temp),
      dewC: num(r.dewp),
      windMs: wind === null ? null : wind * 0.514444,
      rainMm: trace ? TRACE_MM : inches === null ? null : inches * 25.4,
      trace,
      wx: [typeof r.wxString === 'string' ? r.wxString.trim() : '', ...recent].filter(Boolean).join(' '),
      cloud: skyCover([...clouds, typeof r.cover === 'string' ? r.cover : undefined]),
      auto: /\sAUTO\s/.test(raw)
    })
  }
  return obs.sort((a, b) => a.t - b.t)
}

/** A trace of rain is counted as this much (the first KSFO replay used the same). */
export const TRACE_MM = 0.05

/** The station names to try, best first. The archive knows American airports by their three letters. */
export function iemStationCandidates(icao: string): string[] {
  const id = icao.toUpperCase()
  if (/^K[A-Z0-9]{3}$/.test(id)) return [id, id.slice(1)]
  if (/^P[AHGMWK][A-Z0-9]{2}$/.test(id)) return [id, id.slice(1)]
  return [id]
}

/** American airports (and territories) report the gauge amount in every routine report. */
export function isGaugeCountry(icao: string): boolean {
  return /^(K[A-Z0-9]{3}|P[AHGMWK][A-Z0-9]{2}|TJ[A-Z0-9]{2}|TI[A-Z0-9]{2})$/.test(icao.toUpperCase())
}

/** Does the airport's gauge speak? True for American airports, and for any station that has reported a trace or a real amount. */
export function hasGauge(icao: string, obs: readonly MetarObs[]): boolean {
  return isGaugeCountry(icao) || obs.some((o) => o.trace || (o.rainMm ?? 0) > 0)
}

const two = (n: number): string => String(n).padStart(2, '0')

/** The archive address for the reports of one airport between two moments (routine reports only, times in UTC). */
export function iemUrl(station: string, fromMs: number, toMs: number): string {
  const a = new Date(fromMs)
  const b = new Date(toMs)
  const q = [
    `station=${encodeURIComponent(station)}`,
    'data=tmpf',
    'data=dwpf',
    'data=sknt',
    'data=p01i',
    'data=wxcodes',
    'data=skyc1',
    'data=skyc2',
    'data=skyc3',
    'data=skyc4',
    `year1=${a.getUTCFullYear()}`,
    `month1=${a.getUTCMonth() + 1}`,
    `day1=${a.getUTCDate()}`,
    `hour1=${a.getUTCHours()}`,
    'minute1=0',
    `year2=${b.getUTCFullYear()}`,
    `month2=${b.getUTCMonth() + 1}`,
    `day2=${b.getUTCDate()}`,
    `hour2=${b.getUTCHours()}`,
    'minute2=0',
    'tz=Etc%2FUTC',
    'format=onlycomma',
    'latlon=no',
    'missing=M',
    'trace=T',
    'direct=no',
    'report_type=3', // routine reports
    'report_type=4' // and the special ones sent when the weather changes
  ]
  return `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?${q.join('&')}`
}

function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(field)
      field = ''
    } else field += c
  }
  out.push(field)
  return out
}

/** Reads the archive's answer. Throws a plain-words Error when the answer is not a table of reports. */
export function parseIemCsv(text: string): MetarObs[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.startsWith('#'))
  const head = lines.shift()
  if (!head || !head.split(',').includes('valid')) {
    throw new Error(`The weather archive did not answer with a table of airport reports (it said: "${(head ?? 'nothing').slice(0, 80)}").`)
  }
  const col = Object.fromEntries(splitCsvLine(head).map((h, i) => [h.trim(), i])) as Record<string, number>
  const num = (f: string[], name: string): number | null => {
    const v = f[col[name] ?? -1]
    if (v === undefined || v === '' || v === 'M') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const obs: MetarObs[] = []
  for (const line of lines) {
    const f = splitCsvLine(line)
    const valid = f[col.valid ?? -1]
    if (!valid) continue
    const t = Date.parse(`${valid.trim().replace(' ', 'T')}${valid.trim().length <= 16 ? ':00' : ''}Z`)
    if (!Number.isFinite(t)) continue
    const tmpf = num(f, 'tmpf')
    const dwpf = num(f, 'dwpf')
    const sknt = num(f, 'sknt')
    const p = (f[col.p01i ?? -1] ?? 'M').trim()
    const trace = p === 'T'
    const inches = p === 'M' || p === '' || trace ? null : Number(p)
    obs.push({
      t,
      tempC: tmpf === null ? null : (tmpf - 32) / 1.8,
      dewC: dwpf === null ? null : (dwpf - 32) / 1.8,
      windMs: sknt === null ? null : sknt * 0.514444,
      rainMm: trace ? TRACE_MM : inches !== null && Number.isFinite(inches) ? inches * 25.4 : null,
      trace,
      wx: (f[col.wxcodes ?? -1] ?? '').trim() === 'M' ? '' : (f[col.wxcodes ?? -1] ?? '').trim(),
      cloud: skyCover(['skyc1', 'skyc2', 'skyc3', 'skyc4'].map((n) => f[col[n] ?? -1]))
    })
  }
  return obs.sort((a, b) => a.t - b.t)
}

// ------------------------------------------------------------------------------------------------------- the model

/** One hour from the weather model. `end` is when the hour ends (the model labels sums and averages by the end of the hour). */
export interface ModelHour {
  end: number
  precipMm: number
  snowCm: number
  snowDepthCm: number | null
  tempC: number
  dewC: number
  windMs: number
  solarWm2: number
  cloud: number
}

export interface ModelData {
  hours: ModelHour[]
  /** The airport's time zone name, for printing local times. */
  timezone: string | null
  elevationM: number | null
}

const MODEL_FIELDS = 'precipitation,snowfall,snow_depth,temperature_2m,dew_point_2m,wind_speed_10m,shortwave_radiation,cloud_cover'

/** The Open-Meteo address: history and forecast in one answer, times as Unix seconds, wind in metres per second. */
export function openMeteoUrl(lat: number, lon: number, fromMs: number, toMs: number, nowMs: number): string {
  const pastDays = Math.min(92, Math.max(0, Math.ceil((nowMs - fromMs) / DAY_MS) + 1))
  const forecastDays = Math.min(16, Math.max(2, Math.ceil((toMs - nowMs) / DAY_MS) + 2))
  const q = [
    `latitude=${lat.toFixed(4)}`,
    `longitude=${lon.toFixed(4)}`,
    `hourly=${MODEL_FIELDS}`,
    `past_days=${pastDays}`,
    `forecast_days=${forecastDays}`,
    'timezone=auto',
    'timeformat=unixtime',
    'wind_speed_unit=ms'
  ]
  return `https://api.open-meteo.com/v1/forecast?${q.join('&')}`
}

/** Reads the Open-Meteo answer. Throws a plain-words Error when it is not one. */
export function parseOpenMeteo(text: string): ModelData {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error('The weather model (Open-Meteo) did not answer with data.')
  }
  const h = j.hourly as Record<string, (number | null)[]> | undefined
  if (!h || !Array.isArray(h.time)) {
    const why = typeof j.reason === 'string' ? ` It said: ${j.reason}` : ''
    throw new Error(`The weather model (Open-Meteo) did not answer with hourly data.${why}`)
  }
  const get = (name: string, i: number, fallback: number): number => {
    const v = h[name]?.[i]
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }
  const hours: ModelHour[] = h.time.map((sec, i) => {
    const depth = h.snow_depth?.[i]
    return {
      end: (sec as number) * 1000,
      precipMm: get('precipitation', i, 0),
      snowCm: get('snowfall', i, 0),
      snowDepthCm: typeof depth === 'number' && Number.isFinite(depth) ? depth * 100 : null,
      tempC: get('temperature_2m', i, NaN),
      dewC: get('dew_point_2m', i, NaN),
      windMs: get('wind_speed_10m', i, NaN),
      solarWm2: get('shortwave_radiation', i, 0),
      cloud: get('cloud_cover', i, 50) / 100
    }
  })
  return {
    hours,
    timezone: typeof j.timezone === 'string' ? j.timezone : null,
    elevationM: typeof j.elevation === 'number' ? j.elevation : null
  }
}

// -------------------------------------------------------------------------------------------------------- merging

const LIQUID = /(DZ|RA|UP|GR|GS)/
/** Present-weather codes with liquid (or hail) precipitation. */
export const hasLiquidWx = (wx: string): boolean => LIQUID.test(wx)

export interface BuildOptions {
  icao: string
  /** For the sun fallback and nothing else. */
  site?: { lat: number; lon: number }
  fromMs: number
  toMs: number
  /** The real "now": hours after it are forecast. */
  nowMs: number
}

export interface BuildResult {
  hours: HourRecord[]
  /** Plain-words remarks about where the numbers came from and what is missing. */
  notes: string[]
  /** How the hours' rain amounts were found: gauge hours, hours judged from the reports, model hours. */
  rainHours: { gauge: number; model: number; reports: number }
  /** Hours where the reports mention rain and the model shows none, and the other way round. Not proof either way. */
  crossCheck: { reportedRainNoModel: number; modelRainNotReported: number }
}

/** A report this recent still says what the weather is doing when the new hour has none yet. */
const STILL_CURRENT_MS = 75 * 60_000

/**
 * The reports for the hour we are in: those made in it so far or, if there are none yet, the latest one for what it says
 * is falling (without its rain amount, which belongs to the hour before, or its "recent rain", which is past).
 */
function reportedSoFar(obs: readonly MetarObs[], inHour: readonly MetarObs[], nowMs: number): MetarObs[] {
  const made = inHour.filter((x) => x.t <= nowMs)
  if (made.length > 0) return made
  let latest: MetarObs | undefined
  for (const x of obs) if (x.t <= nowMs) latest = x
  if (!latest || nowMs - latest.t > STILL_CURRENT_MS) return []
  const falling = latest.wx.split(/\s+/).filter((w) => !w.startsWith('RE')).join(' ')
  return [{ ...latest, rainMm: null, trace: false, wx: falling }]
}

/**
 * Joins the airport reports and the model into one hourly series from `fromMs` to `toMs`.
 * Each hour is labelled by its end; a report belongs to the hour that contains it.
 */
export function buildHours(obs: readonly MetarObs[], model: ModelData | null, o: BuildOptions): BuildResult {
  const notes: string[] = []
  const byEnd = new Map<number, ModelHour>()
  for (const m of model?.hours ?? []) byEnd.set(m.end, m)
  const gauge = hasGauge(o.icao, obs)
  const first = floorToHour(o.fromMs) + HOUR_MS
  const last = ceilToHour(o.toMs)
  const hours: HourRecord[] = []
  let prev = { tempC: NaN, dewC: NaN, windMs: NaN }
  const rainHours = { gauge: 0, model: 0, reports: 0 }
  const crossCheck = { reportedRainNoModel: 0, modelRainNotReported: 0 }
  // automatic stations that never report any weather cannot be trusted to say it did not rain
  const blind = obs.length > 0 && obs.every((x) => x.auto === true && x.wx === '')
  let missingModel = 0
  let missingWeather = 0
  let ob = 0
  for (let end = first; end <= last; end += HOUR_MS) {
    const forecast = end > o.nowMs
    while (ob < obs.length && obs[ob]!.t <= end - HOUR_MS) ob++
    const inHour: MetarObs[] = []
    for (let k = ob; k < obs.length && obs[k]!.t <= end; k++) inHour.push(obs[k]!)
    // The hour we are in is judged like the ones before it, by what has been reported so far (just after the hour turns,
    // by the latest report), not by the forecast: forecast rain would wet the ground during the hour and then vanish
    // when the hour's reports were counted.
    const underway = forecast && end - HOUR_MS < o.nowMs
    const usable = !forecast ? inHour : underway ? reportedSoFar(obs, inHour, o.nowMs) : []
    const m = byEnd.get(end)
    if (!m) missingModel++

    const avg = (pick: (x: MetarObs) => number | null): number | null => {
      const v = usable.map(pick).filter((x): x is number => x !== null)
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
    }
    const modelOr = (x: number | undefined): number | null => (x !== undefined && Number.isFinite(x) ? x : null)
    const tempFromMetar = avg((x) => x.tempC)
    const tempC = tempFromMetar ?? modelOr(m?.tempC) ?? (Number.isFinite(prev.tempC) ? prev.tempC : 10)
    const dewRaw = avg((x) => x.dewC) ?? modelOr(m?.dewC) ?? (Number.isFinite(prev.dewC) ? prev.dewC : tempC - 3)
    const dewC = Math.min(dewRaw, tempC)
    const windMs = avg((x) => x.windMs) ?? modelOr(m?.windMs) ?? (Number.isFinite(prev.windMs) ? prev.windMs : 2)
    if (tempFromMetar === null && !m) missingWeather++
    prev = { tempC, dewC, windMs }

    const wx = [...new Set(usable.flatMap((x) => (x.wx ? x.wx.split(/\s+/) : [])))].join(' ')
    const cloud = m ? m.cloud : (avg((x) => x.cloud ?? null) ?? 0.5)
    const solarWm2 = m ? m.solarWm2 : o.site ? solarFallbackWm2(o.site.lat, o.site.lon, end, cloud) : 0

    // rain: liquid water that reached the ground in this hour. Open-Meteo reports snowfall in cm (~0.7 cm per mm of water)
    // and precipitation as total liquid equivalent in mm, so convert snowfall to water mm before subtracting.
    const cold = tempC <= SNOW_CONFIG.snowBelowC
    const modelSnowCm = m && cold ? m.snowCm : 0
    const modelSnowWaterMm = modelSnowCm / SNOW_CONFIG.openMeteoCmPerMm
    const modelLiquid = m ? Math.max(0, m.precipMm - modelSnowWaterMm) : null
    let rainMm = 0
    let snowCm = modelSnowCm
    let snowWaterMm = modelSnowWaterMm
    let rainSource: HourRecord['rainSource'] = 'model'
    const gaugeVals = usable.filter((x) => x.rainMm !== null)
    if (gauge && gaugeVals.length > 0) {
      const mm = Math.max(...gaugeVals.map((x) => x.rainMm!))
      rainSource = 'gauge'
      const pureModelSnow = modelSnowCm > 0 && (modelLiquid ?? 0) === 0
      // Treat no liquid and no solid code (empty wx, or non-precip codes like BR, HZ, FG) like empty wx when the model confirms pure snow
      if (cold && !hasLiquidWx(wx) && (hasSolidWx(wx) || pureModelSnow)) {
        snowCm = Math.max(snowCm, mm) // heated gauge measures water equivalent; fresh snow is about 1 cm per mm
        snowWaterMm = Math.max(snowWaterMm, mm)
      } else rainMm = mm
    } else if (usable.length > 0 && !blind) {
      // the airport's own reports decide whether it rained: the average of what they describe, sized by the model
      // where it agrees (within half to double of that)
      const described = usable.reduce((a, x) => a + wxRainMmH(x.wx), 0) / usable.length
      const sized = modelLiquid === null || modelLiquid === 0 ? described : Math.min(2 * described, Math.max(0.5 * described, modelLiquid))
      rainSource = gauge && described === 0 ? 'gauge' : 'reports'
      rainMm = cold && hasSolidWx(wx) && !hasLiquidWx(wx) ? 0 : sized
    } else {
      rainMm = modelLiquid ?? 0
    }
    rainHours[rainSource]++
    if (!forecast && usable.length > 0 && !gauge && m) {
      if (hasLiquidWx(wx) && m.precipMm < 0.05) crossCheck.reportedRainNoModel++
      else if (!wx && m.precipMm >= 1) crossCheck.modelRainNotReported++
    }

    hours.push({
      end,
      rainMm,
      rainSource,
      tempC,
      dewC,
      windMs,
      solarWm2,
      cloud,
      snowCm,
      snowWaterMm,
      snowDepthCm: m ? m.snowDepthCm : null,
      wx,
      fromMetar: tempFromMetar !== null,
      forecast
    })
  }
  if (!model) notes.push('The weather model (Open-Meteo) could not be reached, so cloud comes from the airport reports, sunshine from the sun\'s height, and rain from the airport\'s own gauge or reports.')
  else if (missingModel > 0) notes.push(`The weather model had no data for ${missingModel} of ${hours.length} hours.`)
  if (!obs.length) notes.push('There were no airport reports for this time, so temperature, dew point and wind come from the weather model.')
  if (missingWeather > 0) notes.push(`For ${missingWeather} hours there was neither an airport report nor model data, so the last known weather was carried forward.`)
  if (!gauge) notes.push('This airport has no rain gauge in its reports, so the rain amounts are judged from what the reports describe (drizzle, light, moderate or heavy), sized by the weather model where it agrees.')
  return { hours, notes, rainHours, crossCheck }
}

// -------------------------------------------------------------------------------------------------------- loading

/** Where the last good answers are kept, so a service that does not answer can be covered for a while. */
export interface WeatherCache {
  read<T>(name: string): Promise<{ savedMs: number; data: T } | null>
  write<T>(name: string, data: T): Promise<void>
}

/** Saved reports are kept this long, and the saved model answer is used for at most a day. */
const KEEP_REPORTS_MS = 14 * DAY_MS
const MODEL_STALE_MS = DAY_MS

export interface LoadOptions {
  airport: AirportRef
  /** Start of the history wanted, ms. */
  fromMs: number
  /** End of the hours wanted, ms (may be after "now": those hours are forecast). */
  toMs: number
  nowMs: number
  fetchText: FetchText
  cache?: WeatherCache | undefined
}

export interface Loaded extends BuildResult {
  /** The airport's time zone name (from the model), or null. */
  timezone: string | null
  elevationM: number | null
  /** The archive station that answered, or null. */
  station: string | null
  /** Number of airport reports used. */
  reports: number
  /** Whether the airport's gauge decides the rain. */
  gauge: boolean
}

/** The reports of two sources in time order, one per minute: the first list wins where both have one. */
function joinReports(first: readonly MetarObs[], second: readonly MetarObs[]): MetarObs[] {
  const byMinute = new Map<number, MetarObs>()
  for (const x of [...second, ...first]) byMinute.set(Math.round(x.t / 60_000), x)
  return [...byMinute.values()].sort((a, b) => a.t - b.t)
}

/** The airport's reports: the official service in five-day pieces, and the Iowa State archive if it does not answer. */
async function loadReports(o: LoadOptions, problems: string[]): Promise<{ obs: MetarObs[]; station: string | null }> {
  const from = floorToHour(o.fromMs) - HOUR_MS
  const to = Math.min(o.toMs, o.nowMs) + 2 * HOUR_MS
  let official: MetarObs[] = []
  let officialFailed: string | null = null
  try {
    for (let end = to; end > from; end -= 5 * DAY_MS) {
      official = joinReports(official, parseAwcJson(await o.fetchText(awcUrl(o.airport.icao, end, Math.min(120, (end - from) / HOUR_MS)))))
    }
  } catch (e) {
    officialFailed = (e as Error).message
  }
  // enough on its own only when it also reaches back to the start of the history wanted
  if (officialFailed === null && official.length > 0 && official[0]!.t <= from + DAY_MS) return { obs: official, station: o.airport.icao }
  if (officialFailed !== null) problems.push(`${officialFailed} Using the backup archive (Iowa State).`)
  for (const candidate of iemStationCandidates(o.airport.icao)) {
    try {
      const rows = parseIemCsv(await o.fetchText(iemUrl(candidate, from, to)))
      if (rows.length > 0) return { obs: joinReports(official, rows), station: candidate }
    } catch (e) {
      problems.push((e as Error).message)
    }
  }
  return { obs: official, station: official.length ? o.airport.icao : null }
}

const hoursOld = (ms: number): string => (ms < HOUR_MS ? 'less than an hour' : `${Math.round(ms / HOUR_MS)} hour${Math.round(ms / HOUR_MS) > 1 ? 's' : ''}`)

/** Looks the weather up for one airport and joins it into hours. Never throws for a missing source: it says so in `notes`. */
export async function loadHistory(o: LoadOptions): Promise<Loaded> {
  const problems: string[] = []
  const modelProblems: string[] = []
  const icao = o.airport.icao.toUpperCase()
  const [reports, fresh] = await Promise.all([
    loadReports(o, problems),
    o
      .fetchText(openMeteoUrl(o.airport.lat, o.airport.lon, o.fromMs, o.toMs, o.nowMs))
      .then(parseOpenMeteo)
      .catch((e: Error): null => {
        modelProblems.push(e.message)
        return null
      })
  ])
  let { obs } = reports
  let model: ModelData | null = fresh
  if (o.cache) {
    // keep every report seen, so a short outage loses nothing
    const saved = await o.cache.read<MetarObs[]>(`reports-${icao}`)
    const recent = (saved?.data ?? []).filter((x) => x.t >= o.nowMs - KEEP_REPORTS_MS)
    if (obs.length === 0 && saved && recent.length > 0) problems.push(`No airport reports answered for ${icao}, so I used the ones saved ${hoursOld(o.nowMs - saved.savedMs)} ago.`)
    const all = joinReports(obs, recent)
    if (obs.length > 0) await o.cache.write(`reports-${icao}`, all.filter((x) => x.t >= o.nowMs - KEEP_REPORTS_MS))
    obs = all.filter((x) => x.t >= floorToHour(o.fromMs) - HOUR_MS && x.t <= o.nowMs + HOUR_MS)
    if (model) await o.cache.write(`model-${icao}`, model)
    else {
      const old = await o.cache.read<ModelData>(`model-${icao}`)
      if (old && o.nowMs - old.savedMs <= MODEL_STALE_MS) {
        model = old.data
        modelProblems.push(`I used the weather model answer saved ${hoursOld(o.nowMs - old.savedMs)} ago.`)
      }
    }
  }
  const station = reports.station
  const built = buildHours(obs, model, {
    icao: o.airport.icao,
    site: { lat: o.airport.lat, lon: o.airport.lon },
    fromMs: o.fromMs,
    toMs: o.toMs,
    nowMs: o.nowMs
  })
  return {
    ...built,
    notes: [...modelProblems, ...problems, ...built.notes],
    timezone: model?.timezone ?? null,
    elevationM: model?.elevationM ?? o.airport.elevationM ?? null,
    station,
    reports: obs.length,
    gauge: hasGauge(o.airport.icao, obs)
  }
}

// --------------------------------------------------------------------------------------------------------- totals

/** Total liquid rain in the hours that ended in (toMs - spanMs, toMs], mm, and the heaviest hour. */
export function rainTotals(hours: readonly HourRecord[], toMs: number, spanMs: number): { totalMm: number; heaviestMm: number; heaviestEnd: number | null } {
  let totalMm = 0
  let heaviestMm = 0
  let heaviestEnd: number | null = null
  for (const h of hours) {
    if (h.end <= toMs - spanMs || h.end > toMs) continue
    totalMm += h.rainMm
    if (h.rainMm > heaviestMm) {
      heaviestMm = h.rainMm
      heaviestEnd = h.end
    }
  }
  return { totalMm, heaviestMm, heaviestEnd }
}

/** Rain as the people of the place say it: inches for the USA, millimetres elsewhere, with the other in brackets. */
export function rainWords(mm: number, inches: boolean): string {
  const inch = mm / 25.4
  const mmText = mm < 10 ? mm.toFixed(1) : String(Math.round(mm))
  return inches ? `${inch.toFixed(inch < 1 ? 2 : 1)} in (${mmText} mm)` : `${mmText} mm (${inch.toFixed(2)} in)`
}

