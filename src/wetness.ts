/**
 * The ground model: how wet an airport's ground is, from the rain that fell and the weather since.
 *
 * Rain fills two buckets: a thin water film (about 0.3 mm) and puddle pockets (about 1.5 mm). Rain wets dry patches
 * of ground (1 - exp(-rain / 0.3 mm)). The weather then dries both buckets (Penman-Monteith with surface
 * resistance 0, and the pavement's heat storage), and the share of the ground that is still wet fades as
 * exp(-drying / 0.5 mm), a long tail because the ground is uneven.
 *
 * A third bucket is optional (off unless `deepMm` is set): the big puddles in the low spots. It takes only the rain that
 * is left over once the film and the pockets are full, and it is a lot deeper, so after a downpour it outlasts the pockets
 * by days, as the big puddles on a real airport do. It dries by the same weather.
 *
 * Drainage is optional too (off unless `drainMmH` or `deepDrainMmH` is set): water runs off the pockets and the big
 * puddles at a steady rate whatever the weather, as real pavement sheds standing water down its slope and grooves into
 * the drains. The thin film in the pavement's texture does not run off; it only dries. Nothing runs off while it is freezing.
 *
 * Fog and mist can add water too (off unless `fogMmH` or `mistMmH` is set; on in the mod since 1.2.3): while the airport's
 * own reports say fog or mist and the air is saturated, droplets settle on the pavement and nothing evaporates, so a thin
 * film builds up in the pavement's texture (never puddles), as real pavement is damp in fog even with no rain. Since 1.2.4
 * fog alone stops at damp (FOG_FILM_MM, FOG_WET_SHARE); water that rain left is left as it is.
 *
 * The replay walks the hourly weather in small steps up to the time asked for. How long ago the rain stopped is never
 * typed in: it is simply the hours of replay after the last wet hour.
 *
 * Every number here is an estimate. None has been checked against photographs of a real airport.
 */

import type { GroundSample, GroundState, HourRecord } from './types.ts'
import { HOUR_MS, MINUTE_MS } from './time.ts'
import {
  type FixedHeat,
  type Weather,
  penmanMonteithMmH,
  pressureKpaAt,
  psychrometric,
  slabStep
} from './physics.ts'
import { SNOW_CONFIG, freezeMm, meltMm, snowStoreMm, type SnowConfig } from './snow.ts'

export interface Surface {
  name: string
  /** How much sunshine the pavement reflects. Dark asphalt about 0.1, light concrete about 0.3. */
  albedo: number
  /** Heat the top of the pavement can hold, J per m2 per K (heat-memory model only). */
  slabCapacityJPerM2K: number
}

export const ASPHALT: Surface = { name: 'asphalt', albedo: 0.1, slabCapacityJPerM2K: 150_000 }
export const CONCRETE: Surface = { name: 'concrete', albedo: 0.3, slabCapacityJPerM2K: 200_000 }
export const SURFACES: Record<string, Surface> = { asphalt: ASPHALT, concrete: CONCRETE }

/** How the pavement's heat is treated. The first three are the variants compared on the real KSFO week; the last is the heat memory. */
export type HeatModel = ({ kind: 'storage' } & FixedHeat) | { kind: 'memory' }

export const HEAT_MODELS: Record<'storage' | 'none' | 'boost' | 'memory', HeatModel> = {
  /** A: the pavement soaks up 40 percent of the sun by day and gives back half of the night loss. */
  storage: { kind: 'storage', storageDay: 0.4, storageNight: 0.5, boost: 0 },
  /** B: no heat storage, the water gets all the sun. */
  none: { kind: 'storage', storageDay: 0, storageNight: 0, boost: 0 },
  /** C: A plus the hotter-pavement boost, up to 28 percent more drying in strong sun. */
  boost: { kind: 'storage', storageDay: 0.4, storageNight: 0.5, boost: 0.28 },
  /** The pavement keeps its own temperature from hour to hour. */
  memory: { kind: 'memory' }
}

export interface GroundParams {
  /** Depth of the thin film, mm. */
  filmMm: number
  /** Depth the puddle pockets can hold, mm. */
  puddleMm: number
  /**
   * Depth the big puddles in the ground's low spots can hold, mm; 0 means there are none (the default). They fill from
   * the rain left over once the film and the pockets are full, and dry by the same weather as everything else.
   */
  deepMm: number
  /**
   * The most water the big puddles lose in an hour, mm. A thin film on hot pavement can dry at several mm an hour, but deep
   * water stays cooler and dries like an open pan of water (about 1 mm an hour at the very most). Infinity means no limit.
   */
  deepMaxMmH: number
  /**
   * Water that runs off the puddle pockets, mm an hour, whatever the weather (0, the default: none). Real pavement sheds
   * water: runways slope to the sides and have grooves, so it runs into the drains, and some soaks into cracks and joints.
   */
  drainMmH: number
  /** The same for the big puddles in the low spots, mm an hour (0: none): slower, as those spots are where water gathers. */
  deepDrainMmH: number
  /**
   * Water fog leaves on the pavement, mm an hour (0, the default: none), while the airport's reports say fog (FG, also
   * freezing fog, fog patches and shallow fog) and the air is saturated (see fogWaterMmH). It goes into the thin film only.
   */
  fogMmH: number
  /** The same for mist (BR), mm an hour (0: none). */
  mistMmH: number
  /** Rain that wets about two thirds of the dry patches, mm. */
  patchMm: number
  /** Mean depth of the ground's low spots, mm: sets how long the wet share lingers. */
  pocketDepthMm: number
  surface: Surface
  heat: HeatModel
  /** Multiplies the drying rate (1.3 and 0.7 were the sensitivity runs). */
  dryingScale: number
  /** Replay step in minutes. 60 reproduces the first throwaway script exactly. */
  stepMinutes: number
  /** Psychrometric constant override, kPa per K. When null it comes from the elevation. */
  gamma: number | null
  elevationM: number
  /** Real Snow: snow/ice stores, pavement-temperature melt and freezing. Off by default (plain calculator & Real Snow Off). */
  realSnow?: boolean
  /** Optional override for snow tuning numbers (defaults to SNOW_CONFIG). */
  snowConfig?: SnowConfig
}

export const DEFAULT_PARAMS: GroundParams = {
  filmMm: 0.3,
  puddleMm: 1.5,
  deepMm: 0,
  deepMaxMmH: Infinity,
  drainMmH: 0,
  deepDrainMmH: 0,
  fogMmH: 0,
  mistMmH: 0,
  patchMm: 0.3,
  pocketDepthMm: 0.5,
  surface: ASPHALT,
  heat: HEAT_MODELS.storage,
  dryingScale: 1,
  stepMinutes: 10,
  gamma: null,
  elevationM: 0
}

export const DRY_GROUND: GroundState = { wet: 0, filmMm: 0, puddleMm: 0 }

/**
 * What the running mod uses on top of the defaults: the pavement keeps its own heat, the puddle pockets take 3.7 mm (they
 * look full after about 4 mm of rain), and the low spots hold up to 15 mm of big puddles (about 0.6 in, the rim depth of
 * the sags and blocked drains of a real airport). The 15 mm is an estimate, fitted by eye to one photograph: LAX in the
 * afternoon after a day of sun that followed a long storm, with long puddles still standing.
 *
 * Since 1.2.1 standing water also drains: 0.3 mm an hour runs off the pockets and 0.1 mm an hour off the big puddles,
 * whatever the weather, so even in thick fog (no evaporation at all) full pockets are empty in about 12 hours and full big
 * puddles in about 6 days. Before, water left only by evaporating, and a cold, damp winter evaporates almost nothing: Leeds
 * (EGNM) had 32.9 mm of rain and only 4.3 mm of drying in the 10 days to 8 Dec 2026, so it read "soaked" all that time
 * while the real airport reported a dry runway (a player's report, 7 Dec 2026). Replayed on those same days, Leeds reads
 * soaked only in the downpours of 27 to 29 Nov, wet in the drizzle and fog, and dry in the dry spell of 2 to 4 Dec; LAX
 * after its storm of 2 Dec dries about as before (about 6 hours sooner).
 *
 * The thin wet layer still only dries, so in fog it stays wet, as real runways do: airports that still put the runway's
 * state in their weather reports said so in those same days (Kaliningrad, UMKK, reported its runway wet for three days of
 * mild, near-saturated air with no rain, 3 to 6 Dec 2026; St Petersburg, ULLI, wet for 13 hours after rain and then
 * damp for a day and a half). An extra 0.03 mm an hour of drying for it was tried and dropped: it made Leeds read dry in
 * thick fog (visibility 200 to 600 m, 5 Dec 2026). The rates are estimates, not yet checked by eye in the sim.
 *
 * Since 1.2.3 fog and mist also bring water: 0.01 mm an hour while the airport reports fog and 0.005 while it reports mist,
 * when the air is saturated (temperature and dew point within FOG_SPREAD_C), into the thin film only. A player at
 * Paris-Orly (LFPO) saw "Dry" in two days of fog and mist at -1 C (M01/M01) while the real ground was wet (flightsim.to,
 * 8 Dec 2026): the last rain there was 1 mm on 2 Dec, and fog added nothing. About 0.015 mm already darkens the pavement,
 * so an hour or two of fog makes it damp; the weather dries the film again once the air is no longer saturated. The rates
 * are estimates (fog water settling on flat ground, about 0.005 to 0.02 mm an hour), not yet checked by eye in the sim.
 *
 * Since 1.2.4 fog alone stops at damp (his call, 8 Dec 2026: "the fog should be damp look"): it fills the film up to
 * FOG_FILM_MM and the wet share up to FOG_WET_SHARE at most, which the sim shows as clearly damp (3.3; wet starts at 3.7).
 * In 1.2.3 about a day of steady fog made it look wet. Rain still decides when it rains, and the water rain left is left
 * as it is, so wet ground stays wet in fog until the air dries it (his choice too, "Stay wet").
 */
export const MOD_MODEL: Partial<GroundParams> = { heat: HEAT_MODELS.memory, puddleMm: 3.7, deepMm: 15, deepMaxMmH: 1, drainMmH: 0.3, deepDrainMmH: 0.1, fogMmH: 0.01, mistMmH: 0.005 }

const keepStores = (s: GroundState): Partial<GroundState> => ({
  ...(s.snowMm !== undefined ? { snowMm: s.snowMm } : {}),
  ...(s.iceMm !== undefined ? { iceMm: s.iceMm } : {})
})

/**
 * Rain falls on the ground: it wets dry patches, fills the film first, and what is left over fills the puddle pockets.
 * Once the pockets are full the rest runs into the big puddles (when the model has them); anything past that is lost.
 */
export function rainStep(s: GroundState, rainMm: number, p: GroundParams): GroundState {
  if (!(rainMm > 0)) return s
  let film = s.filmMm + rainMm
  let puddle = s.puddleMm
  let spill = 0
  if (film > p.filmMm) {
    const fill = puddle + (film - p.filmMm)
    puddle = Math.min(p.puddleMm, fill)
    spill = fill - puddle
    film = p.filmMm
  }
  const next: GroundState = { wet: 1 - (1 - s.wet) * Math.exp(-rainMm / p.patchMm), filmMm: film, puddleMm: puddle, ...keepStores(s) }
  if (p.deepMm > 0) next.deepMm = Math.min(p.deepMm, (s.deepMm ?? 0) + spill)
  return next
}

/** Temperature and dew point at most this far apart, C, count as saturated air (fog and mist leave water only then). */
export const FOG_SPREAD_C = 1

/** Fog in a report's present weather: FG, also freezing fog, fog patches, shallow and partial fog, but not fog nearby (VCFG). */
const isFogCode = (code: string): boolean => /^(FZ|BC|MI|PR)?FG$/.test(code)
/** Mist in a report's present weather. */
const isMistCode = (code: string): boolean => code === 'BR'

/**
 * Water that fog or mist leaves on the pavement in an hour, mm: the droplets settle on it, and in saturated air nothing
 * evaporates. Only while the airport's own reports in that hour say fog (`fogMmH`) or mist (`mistMmH`) and the air is
 * saturated (temperature and dew point within FOG_SPREAD_C). Hours with no report (the forecast, or the weather model
 * alone) bring none.
 */
export function fogWaterMmH(h: Pick<HourRecord, 'wx' | 'tempC' | 'dewC'>, p: Pick<GroundParams, 'fogMmH' | 'mistMmH'>): number {
  if (!(p.fogMmH > 0 || p.mistMmH > 0) || !h.wx) return 0
  if (!(h.tempC - h.dewC <= FOG_SPREAD_C)) return 0
  const codes = h.wx.trim().split(/\s+/)
  if (codes.some(isFogCode)) return Math.max(0, p.fogMmH)
  if (codes.some(isMistCode)) return Math.max(0, p.mistMmH)
  return 0
}

/** The water fog and mist left in the hours that ended in (toMs - spanMs, toMs], mm. */
export function fogTotalMm(hours: readonly HourRecord[], toMs: number, spanMs: number, p: Pick<GroundParams, 'fogMmH' | 'mistMmH'>): number {
  let mm = 0
  for (const h of hours) if (h.end > toMs - spanMs && h.end <= toMs) mm += fogWaterMmH(h, p)
  return mm
}

/** Fog water this deep, mm, or more in the last day is worth a sentence: about the depth that already darkens the pavement. */
export const FOG_NOTE_MM = 0.015

/**
 * Fog alone fills the thin film up to this depth at most, mm (since 1.2.4): enough to darken the pavement (FOG_NOTE_MM),
 * a sixth of what the film holds after rain.
 */
export const FOG_FILM_MM = 0.05

/** Fog alone wets up to this share of the ground at most (since 1.2.4): the sim then shows it clearly damp, never wet. */
export const FOG_WET_SHARE = 0.3

/**
 * Fog or mist puts `mm` of water on the ground: into the thin film only (never into the puddles), and it wets the dry
 * patches the way rain does. It stops at damp: the film up to FOG_FILM_MM and the wet share up to FOG_WET_SHARE, and
 * water already there from rain is left as it is, so wet ground stays wet. The weather dries it again as usual.
 */
export function fogStep(s: GroundState, mm: number, p: GroundParams): GroundState {
  if (!(mm > 0)) return s
  const add = Math.min(mm, Math.max(0, Math.min(FOG_FILM_MM, p.filmMm) - s.filmMm))
  if (!(add > 0)) return s
  const wet = Math.max(s.wet, Math.min(FOG_WET_SHARE, 1 - (1 - s.wet) * Math.exp(-add / p.patchMm)))
  return { ...s, wet, filmMm: s.filmMm + add }
}

/**
 * The weather dries the ground by `evapMm` of water over `hours`. The film and the pockets lose that depth, and the wet
 * share fades with it. The big puddles lose it too, but never faster than `deepMaxMmH` (pass the length of the step for
 * that limit to apply).
 */
export function dryStep(s: GroundState, evapMm: number, p: GroundParams, hours = 0): GroundState {
  if (!(evapMm > 0)) return s
  const next: GroundState = {
    wet: s.wet * Math.exp(-evapMm / p.pocketDepthMm),
    filmMm: Math.max(0, s.filmMm - evapMm),
    puddleMm: Math.max(0, s.puddleMm - evapMm),
    ...keepStores(s)
  }
  if (s.deepMm !== undefined) next.deepMm = Math.max(0, s.deepMm - (hours > 0 ? Math.min(evapMm, p.deepMaxMmH * hours) : evapMm))
  return next
}

/**
 * Water on frozen pavement freezes over time and stops counting as wet: built on the same shape as dryStep, moving the
 * water taken out of the film, pockets and big puddles into the ice store so it melts back into water when the pavement thaws.
 */
export function freezeStep(s: GroundState, amountMm: number, p: GroundParams): GroundState {
  if (!(amountMm > 0)) return s
  const before = s.filmMm + s.puddleMm + (s.deepMm ?? 0)
  const filmMm = Math.max(0, s.filmMm - amountMm)
  const puddleMm = Math.max(0, s.puddleMm - amountMm)
  const deepMm = s.deepMm !== undefined ? Math.max(0, s.deepMm - amountMm) : undefined
  const after = filmMm + puddleMm + (deepMm ?? 0)
  const frozenWater = Math.max(0, before - after)
  const next: GroundState = {
    wet: s.wet * Math.exp(-amountMm / p.pocketDepthMm),
    filmMm,
    puddleMm,
    ...(deepMm !== undefined ? { deepMm } : {}),
    ...(s.snowMm !== undefined ? { snowMm: s.snowMm } : {}),
    iceMm: (s.iceMm ?? 0) + frozenWater
  }
  return next
}

/**
 * Water runs off over `hours`: the puddle pockets lose `drainMmH` an hour and the big puddles `deepDrainMmH`, whatever the
 * weather. The film and the wet share are left alone: the thin water in the pavement's texture does not run off. The caller
 * leaves this out while it is freezing.
 */
export function drainStep(s: GroundState, hours: number, p: Pick<GroundParams, 'drainMmH' | 'deepDrainMmH'>): GroundState {
  if (!(hours > 0) || !(p.drainMmH > 0 || p.deepDrainMmH > 0)) return s
  const next: GroundState = { ...s, puddleMm: Math.max(0, s.puddleMm - Math.max(0, p.drainMmH) * hours) }
  if (s.deepMm !== undefined) next.deepMm = Math.max(0, s.deepMm - Math.max(0, p.deepDrainMmH) * hours)
  return next
}

/** The ground over time, as the replay saw it. */
export interface Trajectory {
  params: GroundParams
  /** After each step, oldest first. The first sample is the dry start. */
  samples: GroundSample[]
  /** The ground at any moment between the start and the end (steps are joined with straight lines). */
  at(ms: number): GroundSample
}

function makeSample(t: number, s: GroundState, p: GroundParams, extra: Partial<GroundSample>): GroundSample {
  return {
    t,
    wet: s.wet,
    filmMm: s.filmMm,
    puddleMm: s.puddleMm,
    puddle: p.puddleMm > 0 ? s.puddleMm / p.puddleMm : 0,
    ...(p.deepMm > 0 ? { deepMm: s.deepMm ?? 0, deep: (s.deepMm ?? 0) / p.deepMm } : {}),
    ...(s.snowMm !== undefined ? { snowMm: s.snowMm } : {}),
    ...(s.iceMm !== undefined ? { iceMm: s.iceMm } : {}),
    evapMmH: 0,
    rainMmH: 0,
    frozen: false,
    pavementC: null,
    ...extra
  }
}

function makeTrajectory(samples: GroundSample[], params: GroundParams): Trajectory {
  const at = (ms: number): GroundSample => {
    const first = samples[0]!
    const last = samples[samples.length - 1]!
    if (ms <= first.t) return first
    if (ms >= last.t) return last
    let lo = 0
    let hi = samples.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (samples[mid]!.t <= ms) lo = mid
      else hi = mid
    }
    const a = samples[lo]!
    const b = samples[hi]!
    const f = (ms - a.t) / (b.t - a.t)
    const mix = (x: number, y: number): number => x + (y - x) * f
    return {
      ...b,
      t: ms,
      wet: mix(a.wet, b.wet),
      filmMm: mix(a.filmMm, b.filmMm),
      puddleMm: mix(a.puddleMm, b.puddleMm),
      puddle: mix(a.puddle, b.puddle),
      ...(b.deep !== undefined ? { deepMm: mix(a.deepMm ?? 0, b.deepMm ?? 0), deep: mix(a.deep ?? 0, b.deep) } : {}),
      ...(a.pavementC !== null && b.pavementC !== null ? { pavementC: mix(a.pavementC, b.pavementC) } : {}),
      ...(a.airC !== undefined && b.airC !== undefined ? { airC: mix(a.airC, b.airC) } : {}),
      ...(b.snowMm !== undefined ? { snowMm: mix(a.snowMm ?? 0, b.snowMm) } : {}),
      ...(b.iceMm !== undefined ? { iceMm: mix(a.iceMm ?? 0, b.iceMm) } : {}),
      ...(b.meltMmH !== undefined ? { meltMmH: mix(a.meltMmH ?? 0, b.meltMmH) } : {})
    }
  }
  return { params, samples, at }
}

/**
 * Replays the hourly weather from `fromMs` (the ground starts dry) to `toMs`.
 * `hours` must be in time order. Rain is spread evenly over its hour; the drying uses the hour's weather.
 * When `realSnow` is on, lying snow and falling snow go into a snow store and the pavement temperature decides melt
 * (above 0 C, into the same water model) or freeze (at or below 0 C, into an ice store so the ground dries out).
 */
export function replay(hours: readonly HourRecord[], fromMs: number, toMs: number, override: Partial<GroundParams> = {}): Trajectory {
  const p: GroundParams = { ...DEFAULT_PARAMS, ...override }
  const cfg = p.snowConfig ?? SNOW_CONFIG
  const gamma = p.gamma ?? psychrometric(pressureKpaAt(p.elevationM))
  const stepMs = Math.max(1, p.stepMinutes) * MINUTE_MS
  let state: GroundState = p.realSnow ? { ...DRY_GROUND, snowMm: 0, iceMm: 0 } : DRY_GROUND
  let pavementC: number | null = null
  let lastSnowEndMs: number | null = null
  let prevDepthCm: number | null = null
  const samples: GroundSample[] = [makeSample(fromMs, state, p, p.realSnow ? { meltMmH: 0 } : {})]
  for (const h of hours) {
    const a = Math.max(h.end - HOUR_MS, fromMs)
    const b = Math.min(h.end, toMs)
    const hourSnowWaterMm = p.realSnow ? (h.snowWaterMm ?? h.snowCm / cfg.openMeteoCmPerMm) : 0
    if (b <= a) {
      if (p.realSnow && (h.snowCm > 0 || hourSnowWaterMm > 0) && h.end <= fromMs) lastSnowEndMs = h.end
      continue
    }
    const w: Weather = { tempC: h.tempC, dewC: h.dewC, windMs: h.windMs, solarWm2: h.solarWm2, cloud: h.cloud }
    const fogMm = fogWaterMmH(h, p)
    if (p.realSnow) {
      const snowingNow = h.snowCm > 0 || hourSnowWaterMm > 0
      const hoursSinceSnow = snowingNow ? 0 : lastSnowEndMs === null ? null : Math.max(0, (a - lastSnowEndMs) / HOUR_MS)
      if (h.snowDepthCm !== null && (prevDepthCm === null || h.snowDepthCm !== prevDepthCm)) {
        state = { ...state, snowMm: snowStoreMm(h.snowDepthCm, hoursSinceSnow, cfg) }
        prevDepthCm = h.snowDepthCm
      }
      if (snowingNow) lastSnowEndMs = h.end
    }
    let t0 = a
    while (t0 < b - 1) {
      const t1 = Math.min(b, t0 + stepMs)
      const dtH = (t1 - t0) / HOUR_MS
      if (p.realSnow && hourSnowWaterMm > 0) {
        const pavStart = pavementC ?? w.tempC
        if (pavStart > 0) state = rainStep(state, hourSnowWaterMm * dtH, p)
        else state = { ...state, snowMm: (state.snowMm ?? 0) + hourSnowWaterMm * dtH }
      }
      state = rainStep(state, h.rainMm * dtH, p)
      state = fogStep(state, fogMm * dtH, p)
      let evap: number
      if (p.heat.kind === 'memory') {
        const r = slabStep(pavementC ?? w.tempC, w, state.wet, dtH * 3600, p.surface.albedo, p.surface.slabCapacityJPerM2K, gamma)
        pavementC = r.tsC
        evap = r.evapMmH
      } else {
        evap = penmanMonteithMmH(w, p.surface.albedo, p.heat, gamma)
      }
      evap *= p.dryingScale
      const effectivePavC = pavementC ?? w.tempC
      const frozen = p.realSnow ? effectivePavC <= 0 : h.tempC <= 0
      let meltRateMmH = 0
      if (p.realSnow && !frozen) {
        const available = (state.iceMm ?? 0) + (state.snowMm ?? 0)
        const melted = meltMm(effectivePavC, dtH, available, cfg)
        if (melted > 0) {
          const fromIce = Math.min(state.iceMm ?? 0, melted)
          const fromSnow = Math.min(state.snowMm ?? 0, melted - fromIce)
          state = { ...state, iceMm: (state.iceMm ?? 0) - fromIce, snowMm: (state.snowMm ?? 0) - fromSnow }
          state = rainStep(state, fromIce + fromSnow, p)
          meltRateMmH = (fromIce + fromSnow) / dtH
        }
      }
      state = dryStep(state, evap * dtH, p, dtH)
      if (frozen) {
        if (p.realSnow) state = freezeStep(state, freezeMm(effectivePavC, dtH, cfg), p)
      } else {
        // water runs off the puddles whatever the weather, unless it is ice; the pilot's drying speed scales it too
        state = drainStep(state, dtH * p.dryingScale, p)
      }
      samples.push(
        makeSample(t1, state, p, {
          evapMmH: evap,
          rainMmH: h.rainMm,
          frozen,
          pavementC,
          airC: h.tempC,
          ...(p.realSnow ? { meltMmH: meltRateMmH } : {})
        })
      )
      t0 = t1
    }
  }
  return makeTrajectory(samples, p)
}

/** The ground at one moment: replays from the first hour to `atMs`. */
export function groundAt(hours: readonly HourRecord[], atMs: number, override: Partial<GroundParams> = {}): GroundSample {
  const from = hours.length > 0 ? hours[0]!.end - HOUR_MS : atMs
  return replay(hours, from, atMs, override).at(atMs)
}

/** The last hour with measurable rain (0.25 mm, about 0.01 in) that ended by `upToMs`. */
export function lastMeasurableRain(hours: readonly HourRecord[], upToMs: number, thresholdMm = 0.25): { endMs: number; mm: number } | null {
  let found: { endMs: number; mm: number } | null = null
  for (const h of hours) {
    if (h.end > upToMs + 1) break
    if (h.rainMm >= thresholdMm) found = { endMs: h.end, mm: h.rainMm }
  }
  return found
}

/** The first moment after `afterMs` when the ground is almost dry: under `wetBelow` wet and `puddleBelow` of the puddles (the big ones too). */
export function firstDryAfter(traj: Trajectory, afterMs: number, wetBelow = 0.1, puddleBelow = 0.05): number | null {
  for (const s of traj.samples) {
    if (s.t > afterMs && s.wet < wetBelow && s.puddle < puddleBelow && (s.deep ?? 0) < puddleBelow) return s.t
  }
  return null
}

/** A word for the look of the ground. */
export type Look = 'dry' | 'damp' | 'wet' | 'puddles left' | 'wet with puddles'

/** Big puddles holding less than this share of their depth are too small to count: the ground reads dry again. */
export const BIG_PUDDLE_MIN = 0.1

export function lookOf(s: Pick<GroundSample, 'wet' | 'puddle' | 'deep'>): Look {
  const big = (s.deep ?? 0) >= BIG_PUDDLE_MIN
  if (s.wet < 0.05 && s.puddle < 0.05 && !big) return 'dry'
  const puddles = s.puddle >= 0.1 || big
  const wet = s.wet >= 0.5
  if (puddles && wet) return 'wet with puddles'
  if (puddles) return 'puddles left'
  return wet ? 'wet' : 'damp'
}
