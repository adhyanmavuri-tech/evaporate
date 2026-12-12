/**
 * The brain of the running mod. Given what the sim says now, the ground's real value in the sim and what the ground
 * at an airport should be (from the calculator and that airport's own weather), it decides what to write: the ground
 * value itself and the sim's two rain settings. Pure: no sim, no network, no clock.
 *
 * Measured in the sim (26 Nov 2026): the sim keeps the ground's wetness in rain units (mm per hour) and moves it toward
 * the falling rain with WetSpeed (up) or DrySpeed (down). Writing it wets or dries the ground at once with no rain.
 * 2 still looks dry, 4 is wet with reflections (the sim's own "wet" flag), 6 to 10 soaked with puddles. With DrySpeed 0
 * it stays exactly where it is put.
 *
 * The sim makes the rain you see. This engine alone decides what that rain does to the ground (the sim's own wetting
 * and drying are switched off): the water adds up (damp within minutes even in drizzle, then wet, puddles after about
 * 1.5 mm, soaked at about 4 mm) and is then dried by the airport's weather, and drains away (see MOD_MODEL).
 */
import { BIG_PUDDLE_MIN, DEFAULT_PARAMS, MOD_MODEL, drainStep, dryStep, freezeStep, rainStep, type GroundParams } from '../wetness.ts'
import { SNOW_CONFIG, freezeMm, isSimRain, isSimSnow, type SnowConfig } from '../snow.ts'
import type { GroundFor, HeldLook, PuddleLook } from './choices.ts'

export interface Reading {
  /** The moment the ground is worked out for, ms (see dryingMoment): the running mod passes it in place of the sim's own clock. */
  simMs: number
  onGround: boolean
  groundKt: number
  engineOn: boolean
  /**
   * When the sim gives them: whether any of engines 2 to 4 runs, the fastest fan in percent (N1), and the thrust of the
   * strongest engine in pounds, forward or reverse (aircraft have two, three or four engines).
   */
  otherEnginesOn?: boolean
  n1?: number
  thrustLbf?: number
  /** The names the sim reports for the aircraft: type code, model and title. */
  aircraft?: string
  lat: number
  lon: number
  /** Height above the ground, feet. */
  aglFt: number
  /** The surface under the aircraft: 0 concrete, 4 asphalt, others. */
  surfaceType: number
  /** The sim's wet-surface value: 0 normal, 1 wet. */
  condition: number
  /** 2 none, 4 rain, 8 snow. */
  precipState: number
  rateMmH: number
  tempC: number
  seaLevelMb: number
  visibilityM: number
}

/** What the ground at one airport should be (sim ground value, 0 dry to 10 soaked) at some moments. */
export interface Target {
  icao: string
  points: { t: number; v: number }[]
  /** "here": the airport the aircraft is on or approaching. "arrival": the destination, while flying to it. */
  kind: 'here' | 'arrival'
  /** Arrival only: distance still to go to the destination, and already flown from the departure, km. */
  toGoKm?: number
  fromStartKm?: number
  /** Pavement temperature over the same moments as points, C (for the once-a-second Real Snow loop). */
  pavement?: { t: number; v: number }[]
  /** Weather air temperature over the same moments as points, C (for the live pavement correction). */
  air?: { t: number; v: number }[]
  /** True when the weather model says snow is lying at this airport (used to keep HOLD active). */
  snowLying?: boolean
}

/**
 * What is already known about an airport in its other role (here, or the arrival), to stand in until its own look-up
 * is done: the destination's ground is then known from the moment you are at it.
 */
export function carriedTarget(known: Iterable<{ icao: string; target: Target | null }>, icao: string, kind: Target['kind']): Target | null {
  for (const k of known) {
    if (k.icao === icao && k.target) {
      return {
        icao,
        kind,
        points: k.target.points,
        ...(k.target.pavement ? { pavement: k.target.pavement } : {}),
        ...(k.target.air ? { air: k.target.air } : {}),
        ...(k.target.snowLying !== undefined ? { snowLying: k.target.snowLying } : {})
      }
    }
  }
  return null
}

export interface Settings {
  wet: number
  dry: number
}

/** The sim's own values. */
export const SIM_DEFAULTS: Settings = { wet: 0.003, dry: 0.001 }
/** The engine is in charge: the sim neither wets nor dries the ground; it stays where the engine puts it. */
export const HOLD: Settings = { wet: 0, dry: 0 }

export interface Tuning {
  /** The fastest the ground may change on the ground, value per second (10 in about 3 minutes). */
  groundRate: number
  /** With no weather data a wet ground dries at this rate, value per second (10 in about an hour). */
  fallbackRate: number
  /** The destination's ground is set from this far out (about 160 miles). */
  arriveKm: number
  /** The ground is left alone until this far from the departure and this high above the ground. */
  leaveKm: number
  highFt: number
  /** How fast the ground dries away at cruise, and how fast it is set near the destination, value per second. */
  cruiseRate: number
  arrivalRate: number
}

export const DEFAULT_TUNING: Tuning = { groundRate: 0.055, fallbackRate: 0.003, arriveKm: 260, leaveKm: 100, highFt: 10_000, cruiseRate: 10 / 900, arrivalRate: 10 / 600 }

export interface Decision {
  settings: Settings
  /** The ground value to write now, or null to leave it. */
  ground: number | null
  /** Plain words, shown to the pilot. */
  reason: string
  want: number | null
}

/** Rain or drizzle falling on the aircraft (bit 4 stays rain even below freezing, keeping freezing rain as rain). */
export const isRain = (r: Pick<Reading, 'precipState' | 'rateMmH'>): boolean => isSimRain(r)

/** Snow falling on the aircraft (bit 8, or non-rain precipitation at or below SNOW_CONFIG.snowBelowC). */
export const isSnow = (r: Pick<Reading, 'precipState' | 'rateMmH' | 'tempC'>, cfg: SnowConfig = SNOW_CONFIG): boolean => isSimSnow(r, cfg)

/**
 * Live Weather check. There is no clean flag to read, but the sim's custom presets give away their standard values
 * (about 15 C, 1013 mb, very long visibility).
 */
export function looksLikeLiveWeather(r: Pick<Reading, 'tempC' | 'seaLevelMb' | 'visibilityM'>): boolean {
  const preset = Math.abs(r.tempC - 15) < 0.05 && Math.abs(r.seaLevelMb - 1013.25) < 0.2 && r.visibilityM > 100_000
  return !preset
}

/**
 * The sim values that can be seen, from pictures taken at a gate (26 Nov 2026, same daylight view against dry):
 * 2 still looks dry, 3 is only faintly damp (and showed nothing at night), 3.3 is clearly damp, 4 wet with reflections.
 * `visible` is the lowest value the words call damp, `wetFrom` the lowest they call wet.
 */
export const LOOK = { visible: 3, damp: 3.3, wetFrom: 3.7, wet: 4 }

/** Water this deep (mm) already darkens the ground: about three minutes of drizzle. */
export const DAMP_FILM_MM = 0.015

/**
 * What the ground value is at least while big puddles stand in the low spots: `from` when they are nearly gone (a faint
 * damp), `to` when they are full (between clearly damp and wet). The sim has ONE number for the whole airport, so it cannot
 * show dry pavement with a few big puddles on it: any value that shows puddles makes the pavement look wet too, and he
 * judged that too wet (2 Dec 2026, LAX, 18:35, 71% of the depth left: 5.0 was "too wet, damp is appropriate"). So the
 * floor stays in the damp range: about 3.3 with 70% left. Tuned by eye in the sim, still an estimate.
 */
export const BIG_PUDDLES = { from: 2.95, to: 3.45 }

/**
 * The same floor for each way the pilot can choose to have big puddles look (the tablet's "Big puddles" choice): damp is
 * the one above, the default; wet is the first guess, which he found too wet (the whole apron looks wet and shiny); off
 * holds nothing up, so the ground dries as soon as the pavement does.
 */
export const PUDDLE_LOOKS: Record<Exclude<PuddleLook, 'off'>, { from: number; to: number }> = { damp: BIG_PUDDLES, wet: { from: 3.7, to: 5.5 } }

/**
 * The sim value that looks like a calculated ground: `wet` is the share of the ground still wet, `puddle` the share of
 * the puddle space still full, `filmMm` the water lying on it, `deep` the share of the big puddles' depth left. Any water,
 * even drizzle, looks damp; more rain makes it look wet. After heavier rain damp patches stay for a while when the water
 * itself is gone. Puddles show only above a third of the space (about 1.5 mm of rain with the mod's model). Big puddles
 * hold the value up (see BIG_PUDDLES) long after the pockets have dried.
 */
export function groundValue(wet: number, puddle: number, filmMm = 0, deep = 0, look: PuddleLook = 'damp'): number {
  const damp = filmMm >= DAMP_FILM_MM || wet >= 0.35
  const film = damp ? LOOK.damp + (LOOK.wet - LOOK.damp) * Math.min(1, Math.max(0, (wet - 0.3) / 0.4)) : 0
  const pools = puddle < 0.33 ? 0 : 4 + 6 * Math.min(1, (puddle - 0.33) / 0.67)
  // `look` is how the pilot chose the big puddles to look while they stand (see PUDDLE_LOOKS)
  const floor = look === 'off' ? null : PUDDLE_LOOKS[look]
  const big = floor === null || deep < BIG_PUDDLE_MIN ? 0 : floor.from + (floor.to - floor.from) * Math.min(1, deep)
  return Math.round(Math.min(10, Math.max(film, pools, big)) * 100) / 100
}

// ------------------------------------------------------------------------------------- water from the sim's rain

/** Water on the ground from the sim's own rain, as the ground model sees it. */
export interface Water {
  wet: number
  filmMm: number
  puddleMm: number
  /** The big puddles in the low spots, mm; absent when there are none. */
  deepMm?: number
}
export const DRY_WATER: Water = { wet: 0, filmMm: 0, puddleMm: 0 }
/** The mod's ground model: puddles need about 1.5 mm of rain and are full at about 4 mm; heavier rain makes big puddles. */
export const MOD_GROUND: GroundParams = { ...DEFAULT_PARAMS, ...MOD_MODEL }
/** Drying when there is no weather look-up yet, mm of water an hour. */
export const DEFAULT_DRYING_MMH = 0.2

/**
 * One step of that water: the sim's rain adds to it; without rain the weather dries it. Either way water runs off the
 * puddles (MOD_MODEL's drainage, times `scale`, the pilot's drying speed), unless frozen.
 * With `realSnow` on, `pavementC` decides: snow on warm pavement (> 0 C) melts on contact into rainStep; snow on frozen
 * pavement (<= 0 C) adds no water; water on frozen pavement freezes over time via freezeStep instead of draining.
 */
export function waterStep(
  water: Water,
  r: Pick<Reading, 'precipState' | 'rateMmH'> & Partial<Pick<Reading, 'tempC'>>,
  dtSeconds: number,
  dryingMmH = DEFAULT_DRYING_MMH,
  scale = 1,
  snow?: { realSnow?: boolean; pavementC?: number; snowConfig?: SnowConfig }
): Water {
  const hours = dtSeconds / 3600
  if (snow?.realSnow) {
    const cfg = snow.snowConfig ?? SNOW_CONFIG
    const pavC = snow.pavementC ?? r.tempC ?? 10
    const frozen = pavC <= 0
    const snowing = typeof r.tempC === 'number' && isSnow({ precipState: r.precipState, rateMmH: r.rateMmH, tempC: r.tempC }, cfg)
    let next: Water
    if (isRain(r)) next = rainStep(water, r.rateMmH * hours, MOD_GROUND)
    else if (snowing) next = frozen ? water : rainStep(water, r.rateMmH * hours, MOD_GROUND)
    else next = dryStep(water, Math.max(0, dryingMmH) * hours, MOD_GROUND, hours)
    return frozen ? freezeStep(next, freezeMm(pavC, hours, cfg), MOD_GROUND) : drainStep(next, hours * Math.max(0, scale), MOD_GROUND)
  }
  const next = isRain(r) ? rainStep(water, r.rateMmH * hours, MOD_GROUND) : dryStep(water, Math.max(0, dryingMmH) * hours, MOD_GROUND, hours)
  return typeof r.tempC === 'number' && r.tempC <= 0 ? next : drainStep(next, hours * Math.max(0, scale), MOD_GROUND)
}

export const waterValue = (w: Water, look: PuddleLook = 'damp'): number => groundValue(w.wet, w.puddleMm / MOD_GROUND.puddleMm, w.filmMm, (w.deepMm ?? 0) / MOD_GROUND.deepMm, look)

/** The water that matches a ground value, so new rain adds to what is already there. */
export function waterFrom(v: number): Water {
  if (v < 2.5) return DRY_WATER // looks dry
  if (v < 4) {
    const wet = 0.3 + (0.4 * Math.max(0, v - LOOK.damp)) / (LOOK.wet - LOOK.damp)
    return { wet, filmMm: MOD_GROUND.filmMm * wet, puddleMm: 0 }
  }
  return { wet: 1, filmMm: MOD_GROUND.filmMm, puddleMm: MOD_GROUND.puddleMm * (0.33 + (0.67 * Math.min(6, v - 4)) / 6) }
}

/** On the way in: close enough to the destination, and clear of the departure, for the destination's ground to count. */
export const arriving = (target: Target, tuning: Tuning = DEFAULT_TUNING): boolean =>
  target.kind === 'arrival' && (target.toGoKm ?? Infinity) <= tuning.arriveKm && (target.fromStartKm ?? Infinity) > 30

/** What the sim's rain has left on the ground, and which airport it belongs to. */
export interface RainMemory {
  water: Water
  place: string | null
  raining: boolean
}
export const NO_RAIN: RainMemory = { water: DRY_WATER, place: null, raining: false }

/** The airport the rain around the aircraft counts for: the one you are on or landing at, or the destination on the way in. */
export const rainPlace = (near: string | null, target: Target | null, tuning: Tuning = DEFAULT_TUNING): string | null =>
  near ?? (target && arriving(target, tuning) ? target.icao : null)

/**
 * One step of the rain memory. The water belongs to the place it fell: another airport, or flying high, starts it over.
 * `current` is the ground in the sim now: new rain adds to it. `scale` is the pilot's drying speed (1 normal, 0.5 slower,
 * 2 faster), for the drainage; the weather's drying (`dryingMmH`) has it already.
 */
export function rememberRain(
  memory: RainMemory,
  r: Reading,
  now: { place: string | null; current: number; dt: number; dryingMmH?: number; look?: PuddleLook; scale?: number; realSnow?: boolean; pavementC?: number },
  tuning: Tuning = DEFAULT_TUNING
): RainMemory {
  const place = now.place ?? memory.place
  if (!r.onGround && r.aglFt > tuning.highFt) return { water: DRY_WATER, place, raining: false }
  const moved = memory.place !== null && place !== memory.place
  const pavC = now.pavementC ?? r.tempC
  const raining = isRain(r) || (now.realSnow === true && isSnow(r) && pavC > 0)
  let water = moved ? DRY_WATER : memory.water
  if (raining && (moved || !memory.raining) && now.current > waterValue(water, now.look)) water = waterFrom(now.current)
  return {
    water: waterStep(water, r, now.dt, now.dryingMmH, now.scale, now.realSnow ? { realSnow: true, pavementC: pavC } : undefined),
    place,
    raining
  }
}

// -------------------------------------------------------------------------------------------------- deciding

/**
 * True when the sim has wiped the ground it was given: it does so while a flight loads. Standing still, the ground is
 * then set at once again, as at load, instead of fading back in.
 */
export const wasWiped = (parked: boolean, lastGiven: number | null, current: number): boolean => parked && lastGiven !== null && lastGiven - current > 1

/** The moment the ground is worked out for may be this far past the real time: the weather that can be looked up covers the days around today. */
export const GROUND_CLOCK_HOURS = 48

/** The clock the ground dries by once it is set: the time passing in the sim, or the real time. */
export type DryingMode = 'sim' | 'real'

/** When the ground was last set from real life: the drying clock starts there (the real time then, and the sim's time then). */
export interface DryingClock {
  realMs: number
  simMs: number
}

/**
 * The drying clock stays where it is once the ground at the airport is set. Until then, and whenever the aircraft is away
 * from airports, it starts over from now: the ground is always set for the real time, whatever time the sim shows.
 */
export const followClock = (clock: DryingClock | null, spot: string | null, settled: boolean, simMs: number, nowMs: number): DryingClock =>
  clock === null || spot === null || !settled ? { realMs: nowMs, simMs } : clock

/**
 * The moment the ground is worked out for. The ground is set from the real weather of the real time (the time in the
 * sim does not matter for that); from then on it dries by the clock you choose: the time passing in the sim (a faster
 * sim clock dries it faster, a pause stops it) or the real time. At normal speed they are the same. The sim's time
 * never takes it before the moment the ground was set, nor more than two days past the real time.
 */
export function dryingMoment(mode: DryingMode, clock: DryingClock | null, simMs: number, nowMs: number): number {
  if (mode === 'real' || clock === null) return nowMs
  return Math.min(clock.realMs + Math.max(0, simMs - clock.simMs), nowMs + GROUND_CLOCK_HOURS * 3_600_000)
}

/** The oldest sim date the ground follows: the weather reports that can be looked up go back about this far. */
export const SIM_DATE_OLDEST_MS = Date.UTC(2000, 0, 1)
/** Small tolerance ahead of the real time so clock drift does not trigger the ahead-of-real-time fallback. */
export const SIM_DATE_AHEAD_MINUTES = 30
/** How far a look-up may reach from the real time when the ground is set for the sim's date (the weather then comes from the archives, however long ago). */
export const SIM_DATE_MAX_OFFSET_HOURS = 24 * 366 * 100

/** The moment the ground is worked out for, and what it follows. */
export interface GroundMoment {
  ms: number
  /** 'sim': the date and time the sim shows. 'real': the real time now (and the time passing after it, by the drying clock). */
  mode: GroundFor
  /** True when the pilot chose the sim's date but it cannot be followed (before 2000, ahead of the real time, or no date), so the real time is used instead. */
  fellBack: boolean
}

/**
 * The moment the ground is worked out for, by what the pilot chose to set it for. 'real' is today's way (see dryingMoment):
 * the real weather of the real time, whatever the sim shows. 'sim' is the sim's own date and time, from the real weather
 * recorded then (dates from 2000 up to the real time); the ground then follows the sim's clock, so "Dries by"
 * does not matter. A sim clock more than 30 minutes ahead of the real time (Live Weather still shows today's weather),
 * or a date before 2000 / no date at all, falls back to the real time.
 */
export function groundMoment(groundFor: GroundFor, drying: DryingMode, clock: DryingClock | null, simMs: number, nowMs: number): GroundMoment {
  // a sim time that is not a number (nothing read yet) must never become the moment: it is the real time then
  const real = (fellBack: boolean): GroundMoment => ({ ms: Number.isFinite(simMs) ? dryingMoment(drying, clock, simMs, nowMs) : nowMs, mode: 'real', fellBack })
  if (groundFor === 'real') return real(false)
  const usable = Number.isFinite(simMs) && simMs >= SIM_DATE_OLDEST_MS && simMs - nowMs <= SIM_DATE_AHEAD_MINUTES * 60_000
  return usable ? { ms: simMs, mode: 'sim', fellBack: false } : real(true)
}

/** A gap between two clocks, in plain words. */
export const gapWords = (ms: number): string => {
  const hours = Math.abs(ms) / 3_600_000
  return hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours.toFixed(1)} hours`
}

/**
 * What to tell the pilot about the sim's clock being apart from the real one (more than ten minutes), or about a sim date the
 * mod cannot follow; '' when there is nothing to say. `offMs` is the sim's time minus the real time.
 */
export function clockWords(offMs: number, moment: GroundMoment, drying: DryingMode): string {
  if (!Number.isFinite(offMs) || Math.abs(offMs) <= 10 * 60_000) return ''
  const gap = `The time in your sim is ${gapWords(offMs)} ${offMs < 0 ? 'behind' : 'ahead of'} the real time.`
  if (moment.fellBack) {
    if (offMs > 0) return `Your sim clock is ahead of the real time (${gapWords(offMs)}). Live Weather shows today's weather, so the ground is set for the real time.`
    return `${gap} I follow sim dates from the year 2000 up to the real time, so the ground is set for the real time instead.`
  }
  if (moment.mode === 'sim') {
    return `${gap} The ground is set for your sim's date and time (${new Date(moment.ms).toISOString().slice(0, 16).replace('T', ' ')} UTC), from the real weather of then, and follows your sim's clock from there.`
  }
  return `${gap} The ground is set for the real time, and then ${drying === 'sim' ? 'dries as time passes in your sim, by the weather of the time of day your sim shows' : 'dries by the real time and weather'}.`
}

/** Whether a look-up's values cover a moment: not before it was made (give or take five minutes) and not after its last value. */
export const coversMoment = (points: Target['points'], t: number): boolean =>
  points.length > 0 && t >= points[0]!.t - 5 * 60_000 && t <= points[points.length - 1]!.t

/**
 * Whether an airport's look-up must be made again: after ten minutes, or sooner when the clock in the sim has jumped
 * away from the moments the look-up covers (a new time of day), but never more often than every twenty seconds.
 */
export function lookupStale(ageMs: number, points: Target['points'] | null, when: number): boolean {
  if (ageMs >= 10 * 60_000) return true
  if (ageMs < 20_000 || points === null) return false
  return !coversMoment(points, when)
}

/**
 * True the first time an airport's ground is set: parked at an airport whose weather is known, while the sim's weather
 * looks live. While it looks like a preset nothing is set, so the chance is kept for when that changes (the sim's
 * weather can look like a preset for a moment while a flight loads).
 */
export const firstSet = (parked: boolean, target: Target | null, setFor: string | null, r: Pick<Reading, 'tempC' | 'seaLevelMb' | 'visibilityM'>): boolean =>
  parked && target?.kind === 'here' && setFor !== target.icao && looksLikeLiveWeather(r)

/**
 * A look-up's values as the mod follows them: between look-ups the ground may dry as the forecast says, but forecast
 * rain never wets it. Only rain that was measured or reported does, at the next look-up.
 */
export function followable(points: Target['points']): Target['points'] {
  let least = Infinity
  return points.map((p) => ({ t: p.t, v: (least = Math.min(least, p.v)) }))
}

/** The wanted value at a moment (straight lines between the points). */
export function targetAt(points: Target['points'], t: number): number {
  if (points.length === 0) return 0
  if (t <= points[0]!.t) return points[0]!.v
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    if (t <= b.t) return a.v + ((b.v - a.v) * (t - a.t)) / Math.max(1, b.t - a.t)
  }
  return points[points.length - 1]!.v
}

const toward = (from: number, to: number, most: number): number => (Math.abs(to - from) <= most ? to : from + Math.sign(to - from) * most)

export interface Step {
  /** Seconds since the last decision. */
  dt: number
  /** True the first time this airport's ground is set (at load): it may change at once. */
  first: boolean
  /** What the sim's own rain has left on the ground here, as a ground value (0 when none). */
  simGround?: number
  /** True when Real Snow is on. */
  realSnow?: boolean
  /** True when snow is lying on the ground at this airport (keeps HOLD active). */
  snowLying?: boolean
  /** Live pavement temperature, C (decides whether falling snow melts on contact or stays dry). */
  pavementC?: number
}

export function decide(r: Reading, current: number, target: Target | null, step: Step, tuning: Tuning = DEFAULT_TUNING): Decision {
  if (!looksLikeLiveWeather(r)) {
    return { settings: SIM_DEFAULTS, ground: null, reason: 'Live Weather seems to be off, so I leave the sim alone.', want: null }
  }
  // high up, rain or snow around the aircraft says nothing about any ground you could see
  const high = !r.onGround && r.aglFt > tuning.highFt
  const sim = high ? 0 : (step.simGround ?? 0)
  const snowActive = step.realSnow === true
  const snowOnGround = snowActive && (step.snowLying === true || target?.snowLying === true)
  const snowing = snowActive && isSnow(r) && !high
  const move = (to: number, rate: number): number | null => {
    const next = toward(current, to, rate * step.dt)
    return Math.abs(next - current) > 0.00001 ? next : null
  }
  if (isRain(r) && !high) {
    // the sim makes the rain, the engine decides what it does to the ground: only wetter while it falls
    const there = target && (target.kind === 'here' || arriving(target, tuning)) ? targetAt(target.points, r.simMs) : 0
    const want = Math.max(sim, there)
    const next = Math.max(current, step.first ? want : toward(current, want, tuning.groundRate * step.dt))
    // no rain rate in the words: it changes every second, and the log would fill with the same line
    return { settings: HOLD, ground: next - current > 0.00001 ? next : null, reason: 'Rain in the sim: the ground wets as it adds up.', want }
  }
  if (snowing) {
    const there = target && (target.kind === 'here' || arriving(target, tuning)) ? targetAt(target.points, r.simMs) : 0
    const want = Math.max(sim, there)
    const pavC = step.pavementC ?? r.tempC
    if (pavC > 0) {
      // snow landing on warm pavement melts on contact and counts as water
      const next = Math.max(current, step.first ? want : toward(current, want, tuning.groundRate * step.dt))
      return { settings: HOLD, ground: next - current > 0.00001 ? next : null, reason: 'Snowing on warm pavement: snow melts on contact.', want }
    }
    // frozen pavement: falling snow adds no water; keep HOLD and put the ground back at once if the sim pushed it wetter
    if (current > want + 0.02) {
      return { settings: HOLD, ground: want, reason: 'Snowing in the sim: holding the ground so the sim does not wet it.', want }
    }
    const next = step.first ? want : toward(current, want, tuning.groundRate * step.dt)
    const changed = Math.abs(want - current) > 0.02 && Math.abs(next - current) > 0.00001
    return { settings: HOLD, ground: changed ? next : null, reason: 'Snowing in the sim: holding the ground so the snow shows.', want }
  }
  if (!target) {
    if (high || (!r.onGround && sim < 0.5)) return { settings: HOLD, ground: null, reason: 'In flight with no weather for where you are going: holding the ground.', want: null }
    if (current < 0.5 && sim < 0.5) return { settings: SIM_DEFAULTS, ground: null, reason: 'No weather for here yet; the ground is dry.', want: null }
    const dried = Math.max(sim, current - tuning.fallbackRate * step.dt)
    return { settings: HOLD, ground: Math.abs(dried - current) > 0.00001 ? dried : null, reason: 'No weather for here yet: the wet ground dries slowly.', want: null }
  }
  if (target.kind === 'arrival') {
    // the ground there as it really is now, not a forecast of the landing time
    const want = Math.max(targetAt(target.points, r.simMs), sim)
    const flown = target.fromStartKm ?? Infinity
    // near the destination (but already clear of the departure): set its ground over about ten minutes
    if (arriving(target, tuning)) {
      const g = move(want, tuning.arrivalRate)
      return { settings: HOLD, ground: g, reason: g === null ? `The ground is ready for ${target.icao}.` : `Within 160 miles of ${target.icao}: setting its ground for arrival.`, want }
    }
    // cruise: nothing unusual to see from high up, so the ground goes back to the sim's normal dry look
    if (flown > tuning.leaveKm && r.aglFt > tuning.highFt) {
      const g = move(0, tuning.cruiseRate)
      return { settings: HOLD, ground: g, reason: g === null ? `Cruising: the ground looks normal until about 160 miles from ${target.icao}.` : 'Cruising: letting the ground return to normal, high up.', want }
    }
    return { settings: HOLD, ground: null, reason: 'Climbing out or low: the ground is left as it is.', want }
  }
  // the weather's value, or what the sim's own rain left here, whichever is wetter
  const weather = targetAt(target.points, r.simMs)
  const want = Math.max(weather, sim)
  if (want < 0.5 && current < 0.5 && !snowOnGround) return { settings: SIM_DEFAULTS, ground: null, reason: `${target.icao} should be dry, and the ground is.`, want }
  const next = step.first ? want : toward(current, want, tuning.groundRate * step.dt)
  // tiny differences are left alone; a larger one keeps closing however short the step is (slow sim time)
  const changed = Math.abs(want - current) > 0.02 && Math.abs(next - current) > 0.00001
  const look = want >= 6 ? 'soaked with puddles' : want >= LOOK.wetFrom ? 'wet' : want >= LOOK.visible ? 'damp' : 'dry'
  const source = sim > weather + 0.3 ? 'the rain in your sim and its weather' : 'its weather'
  if (snowOnGround && want < 0.5) {
    return { settings: HOLD, ground: changed ? next : null, reason: `${target.icao} has snow on the ground: holding it dry so the snow shows.`, want }
  }
  return { settings: HOLD, ground: changed ? next : null, reason: `${target.icao} should be ${look}, going by ${source}.`, want }
}

// ---------------------------------------------------------------------------------------- the pilot's own choices

/** The ground value each held look stands for: dry, clearly damp, wet (with reflections), soaked (with puddles). */
export const HELD_LOOK: Record<HeldLook, number> = { dry: 0, damp: LOOK.damp, wet: LOOK.wet, soaked: 8 }

/**
 * "Ground look" set to anything but Auto: the whole ground is held at that look, whatever the weather, the rain in the sim
 * or the time says (the sim neither wets nor dries it), and put back at once if the sim wipes it. For a screenshot or a
 * video shot.
 */
export function decideHeld(look: HeldLook, current: number): Decision {
  const want = HELD_LOOK[look]
  return { settings: HOLD, ground: Math.abs(want - current) > 0.02 ? want : null, reason: `The ground is held at ${look}, as you chose. Pick Auto to follow the weather again.`, want }
}

/** Evaporate switched off: nothing is changed, the sim has its own rain settings back (what is on the ground then dries at the sim's own speed). */
export const decidePaused = (): Decision => ({ settings: SIM_DEFAULTS, ground: null, reason: 'Paused, as you chose: the sim has its own ground back.', want: null })
