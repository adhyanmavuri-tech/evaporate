/**
 * Puts the pieces together for a flight: for each airport the aircraft will be at (the departure at the sim time of load, the
 * destination at its ETA, the SimBrief alternate at ETA plus its time, and any other airport given only a code and an ETA),
 * look up THAT airport's weather, replay the ground to the time the aircraft will be there, and hand the result to the recipe.
 *
 * This is the only module that asks for weather, and it gets the fetch function from outside (`deps`), so tests use recorded
 * answers. It never touches the sim.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AirportIndex, loadAirportFile } from './airports.ts'
import { type FetchText, type WeatherCache, isGaugeCountry, loadHistory, rainTotals } from './history.ts'
import { type LiveSample, groundWithLiveRain, isRaining } from './live.ts'
import { type Log, createLog } from './log.ts'
import { type LegGround, type LegRole, type Recipe, asleepRecipe, buildRecipe } from './recipe.ts'
import { DEFAULT_SIM, type SimCalibration } from './sim.ts'
import { snowReport } from './snow.ts'
import type { Plan, PlanCheck } from './simbrief.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS, ceilToHour, floorToHour, formatLocal, parseIso, toIso, words } from './time.ts'
import type { AirportRef, GroundSample, HourRecord } from './types.ts'
import { BIG_PUDDLE_MIN, DEFAULT_PARAMS, type GroundParams, fogTotalMm, lastMeasurableRain, replay } from './wetness.ts'

export interface FlightOptions {
  /** Surface, pavement-heat model, drying scale and replay step. */
  ground: Partial<GroundParams>
  /** How many days of history to replay. */
  lookbackDays: number
  /** How many hours after the aircraft arrives the ground is followed. */
  timelineHours: number
  timelineStepMinutes: number
  /** The sim clock may be this far from the real time; beyond it Evaporate sleeps. */
  maxClockOffsetHours: number
  cal: SimCalibration
  /** The sim's own weather right now at the departure airport, when the app has read it. */
  live?: LiveSample | null
  /**
   * The running mod's drying clock: the real time and the sim's time at the moment the ground was set. When the sim's clock is
   * an hour or more away from the real one, the ground dries after that moment by the weather of the sim's time of day (see
   * weatherByClock); without it, or with the clocks together, the real weather is used throughout.
   */
  weatherClock?: { realMs: number; simMs: number } | null
}

export const DEFAULT_FLIGHT_OPTIONS: FlightOptions = {
  ground: {},
  lookbackDays: 10,
  timelineHours: 12,
  timelineStepMinutes: 30,
  maxClockOffsetHours: 48,
  cal: DEFAULT_SIM
}

export interface Deps {
  fetchText: FetchText
  log?: Log
  /** Where the last good weather is kept (the running mod gives one; tests and the command line need none). */
  cache?: WeatherCache | undefined
}

export interface LegRequest {
  role: LegRole
  airport: AirportRef
  /** When the aircraft will be there (sim time), ms. */
  atMs: number
}

const withDefaults = (o: Partial<FlightOptions> | undefined): FlightOptions => ({ ...DEFAULT_FLIGHT_OPTIONS, ...o })

/**
 * How many whole hours the sim's clock is behind the real one (negative when it is ahead), when the ground should dry by
 * the weather of the sim's time of day. 0 when there is no clock, the clocks are within half an hour of each other, or the
 * sim's clock is further from the real one than the days the weather covers.
 */
export function weatherShiftHours(clock: FlightOptions['weatherClock'], maxOffsetHours: number): number {
  if (!clock || Math.abs(clock.simMs - clock.realMs) > maxOffsetHours * HOUR_MS) return 0
  return Math.round((clock.realMs - clock.simMs) / HOUR_MS)
}

/** What a look-up made with this clock depends on, so a changed clock is noticed ('' when the real weather is used throughout). */
export const weatherClockKey = (clock: FlightOptions['weatherClock'], maxOffsetHours = DEFAULT_FLIGHT_OPTIONS.maxClockOffsetHours): string => {
  const shift = weatherShiftHours(clock, maxOffsetHours)
  return clock && shift !== 0 ? `${shift}/${ceilToHour(clock.realMs)}` : ''
}

/**
 * The hourly weather to replay when the ground dries by the sim's clock instead of the real one. Up to the end of the real
 * hour that holds `realMs` it is the real weather. After that, each hour is the weather of the hour `shiftHours` earlier
 * (or later, when the sim is ahead), laid end to end on the real timeline, so the ground dries under the sun, wind and
 * air the sim's time of day would have. The borrowed hours bring no rain or snow of their own: rain in the sim is the
 * sim's own, and the mod counts it as it falls.
 */
export function weatherByClock(hours: readonly HourRecord[], realMs: number, shiftHours: number): HourRecord[] {
  if (shiftHours === 0) return [...hours]
  const shift = shiftHours * HOUR_MS
  const joinAt = ceilToHour(realMs)
  const past = hours.filter((h) => h.end <= joinAt)
  const borrowed = hours
    .filter((h) => h.end + shift > joinAt)
    .map((h): HourRecord => ({ ...h, end: h.end + shift, rainMm: 0, snowCm: 0, snowWaterMm: 0, snowDepthCm: null, wx: '' }))
  return [...past, ...borrowed]
}

/** Looks up and replays the ground for each requested airport and time. One look-up per airport, however many times are wanted there. */
export async function groundForLegs(reqs: LegRequest[], nowMs: number, deps: Deps, options?: Partial<FlightOptions>): Promise<LegGround[]> {
  const o = withDefaults(options)
  const loaded = new Map<string, Awaited<ReturnType<typeof loadHistory>>>()
  const icaos = [...new Set(reqs.map((r) => r.airport.icao))]
  // when the ground dries by the sim's clock, the hours after the clock was read come from the sim's time of day, which
  // may lie ahead of the real timeline: the weather is loaded that far too
  const shiftHours = weatherShiftHours(o.weatherClock, o.maxClockOffsetHours)
  const clock = shiftHours !== 0 ? o.weatherClock! : null
  for (const icao of icaos) {
    const mine = reqs.filter((r) => r.airport.icao === icao)
    const first = Math.min(...mine.map((r) => r.atMs))
    const last = Math.max(...mine.map((r) => r.atMs))
    deps.log?.info(`Looking up the weather of the last ${o.lookbackDays} days (and the forecast) for ${icao} ...`)
    const h = await loadHistory({
      airport: mine[0]!.airport,
      fromMs: floorToHour(first) - o.lookbackDays * DAY_MS,
      toMs: last + o.timelineHours * HOUR_MS + Math.max(0, -shiftHours) * HOUR_MS,
      nowMs,
      fetchText: deps.fetchText,
      cache: deps.cache
    })
    for (const n of h.notes) deps.log?.warn(`${icao}: ${n}`)
    loaded.set(icao, h)
  }
  return reqs.map((r): LegGround => {
    const h = loaded.get(r.airport.icao)!
    const hours = clock ? weatherByClock(h.hours, clock.realMs, shiftHours) : h.hours
    const params: Partial<GroundParams> = { ...o.ground, elevationM: h.elevationM ?? r.airport.elevationM ?? 0 }
    const from = hours.length > 0 ? hours[0]!.end - HOUR_MS : r.atMs
    const to = hours.length > 0 ? hours[hours.length - 1]!.end : r.atMs
    const traj = replay(hours, from, Math.min(to, r.atMs + o.timelineHours * HOUR_MS), params)
    let sample: GroundSample = traj.at(r.atMs)
    const simRain = r.role === 'departure' && !!o.live && isRaining(o.live)
    if (simRain) sample = groundWithLiveRain(sample, o.live!.rateMmH, 600)
    const timeline: GroundSample[] = []
    for (let k = 1; k * o.timelineStepMinutes <= o.timelineHours * 60; k++) {
      const t = r.atMs + k * o.timelineStepMinutes * MINUTE_MS
      if (t > to) break
      timeline.push(traj.at(t))
    }
    const notes = [...h.notes]
    if (!clock && r.atMs > nowMs + 30 * MINUTE_MS) {
      notes.push(`This is ${words(r.atMs - nowMs)} from now, so the weather up to then is the weather model's forecast, not measured.`)
    }
    return {
      role: r.role,
      airport: r.airport,
      atMs: r.atMs,
      sample,
      timeline,
      timezone: h.timezone,
      lastRain: lastMeasurableRain(hours, r.atMs),
      rain3DaysMm: rainTotals(hours, r.atMs, 3 * DAY_MS).totalMm,
      fogDayMm: fogTotalMm(hours, r.atMs, DAY_MS, { ...DEFAULT_PARAMS, ...params }),
      inches: isGaugeCountry(r.airport.icao),
      gauge: h.gauge,
      snow: snowReport(r.airport.icao, hours, r.atMs, sample.wet > 0.05 || sample.puddle > 0.05 || (sample.deep ?? 0) >= BIG_PUDDLE_MIN),
      notes,
      simRain
    }
  })
}

/** The clock rule: Live Weather may be on with any sim clock, but only within about two days of the real date. */
function clockProblem(simMs: number, nowMs: number, o: FlightOptions, what: string): string | null {
  const off = Math.abs(simMs - nowMs) / HOUR_MS
  if (off <= o.maxClockOffsetHours) return null
  return `${what} is ${words(Math.abs(simMs - nowMs))} from the real time (${formatLocal(nowMs, null)}), and I only work within about ${Math.round(o.maxClockOffsetHours / 24)} days of today, so Evaporate sleeps. The weather it can look up only covers the days around today.`
}

export interface PlanFlightInput {
  plan: Plan
  check: PlanCheck
  /** The sim date and time at load, ms. */
  simMs: number
  nowMs: number
}

/**
 * The recipe for a SimBrief flight: departure at the sim time of load, destination at load plus the planned block time,
 * the alternate(s) at that ETA plus their time from the destination. Each from its own weather.
 */
export async function planFlight(input: PlanFlightInput, deps: Deps, options?: Partial<FlightOptions>): Promise<Recipe> {
  const o = withDefaults(options)
  const { plan, simMs, nowMs } = input
  const source: Recipe['source'] = { kind: 'simbrief', reasons: input.check.reasons }
  const asleep = clockProblem(simMs, nowMs, o, `The sim clock (${toIso(simMs)})`)
  if (asleep) return asleepRecipe(simMs, nowMs, source, asleep, o.cal)
  const etaMs = simMs + plan.blockSeconds * 1000
  const reqs: LegRequest[] = [
    { role: 'departure', airport: plan.origin, atMs: simMs },
    { role: 'destination', airport: plan.destination, atMs: etaMs },
    ...plan.alternates.map((a): LegRequest => ({ role: 'alternate', airport: a, atMs: etaMs + (a.eteSeconds ?? 0) * 1000 }))
  ]
  const legs = await groundForLegs(reqs, nowMs, deps, o)
  return buildRecipe({ simMs, nowMs, legs, source, cal: o.cal })
}

const here = path.dirname(fileURLToPath(import.meta.url))
let cachedIndex: AirportIndex | null = null

/** The airport list shipped in data/airports.json. */
export function defaultAirportIndex(): AirportIndex {
  cachedIndex ??= new AirportIndex(loadAirportFile(path.resolve(here, '..', 'data', 'airports.json')))
  return cachedIndex
}

export interface RecipeForOptions extends Partial<FlightOptions> {
  /** The airport's position, when it is not in the list. */
  airport?: AirportRef
  index?: AirportIndex
  /** What the first leg is called in the recipe. */
  role?: LegRole
  /** The real time now, ms (default: the clock). */
  nowMs?: number
  /** The airport the aircraft comes from: its own weather gives the ground this one is reached from. */
  from?: { icao: string; at: string | number; airport?: AirportRef }
  /** Or give the state directly, in the sim's wetness (1 = soaked, about 0.65 after a standard burst, 0 = dry). */
  previous?: { icao: string | null; at: string | number; simWetness: number; note?: string }
  source?: Recipe['source']
}

function resolve(icao: string, index: AirportIndex | undefined, given: AirportRef | undefined): AirportRef {
  if (given) return given
  const a = (index ?? defaultAirportIndex()).find(icao)
  if (!a) throw new Error(`I do not know the airport ${icao.toUpperCase()}. Give its position (latitude and longitude) as well.`)
  return a
}

const asMs = (t: string | number): number => (typeof t === 'number' ? t : parseIso(t))

/**
 * The recipe for ANY airport, given only its code and the time the aircraft will be there. This is what an unplanned
 * diversion uses: the airport's own rain history and forecast give its ground at that time, and `from` or `previous` say what
 * the ground was before, so the recipe can say whether reaching it means drying or wetting.
 */
export async function recipeFor(icao: string, eta: string | number, deps?: Partial<Deps>, options: RecipeForOptions = {}): Promise<Recipe> {
  const o = withDefaults(options)
  const etaMs = asMs(eta)
  const nowMs = options.nowMs ?? Date.now()
  const fetchText = deps?.fetchText ?? (await import('./net.ts')).createFetchText()
  const d: Deps = { fetchText, log: deps?.log ?? createLog(), cache: deps?.cache }
  const airport = resolve(icao, options.index, options.airport)
  const source: Recipe['source'] = options.source ?? { kind: 'icao-eta', reasons: [`Working out ${airport.icao} for ${toIso(etaMs)} from that airport's own weather.`] }
  const asleep = clockProblem(etaMs, nowMs, o, `The time asked for (${toIso(etaMs)})`)
  if (asleep) return asleepRecipe(etaMs, nowMs, source, asleep, o.cal)
  const role = options.role ?? 'other'
  const reqs: LegRequest[] = []
  let previous: Parameters<typeof buildRecipe>[0]['previous']
  if (options.from) {
    const fromAirport = resolve(options.from.icao, options.index, options.from.airport)
    reqs.push({ role: 'other', airport: fromAirport, atMs: asMs(options.from.at) })
  } else if (options.previous) {
    previous = { icao: options.previous.icao, atMs: asMs(options.previous.at), simWetness: options.previous.simWetness, note: options.previous.note ?? 'The ground the sim has now.' }
  }
  reqs.push({ role, airport, atMs: etaMs })
  const legs = await groundForLegs(reqs, nowMs, d, o)
  return buildRecipe({ simMs: reqs[0]!.atMs, nowMs, legs, source, cal: o.cal, previous })
}
