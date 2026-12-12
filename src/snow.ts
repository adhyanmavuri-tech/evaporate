/**
 * Real Snow: snow and ice rules built on top of the Real Wet Ground model, plus plain-words snow reports.
 *
 * All tunable snow numbers live in SNOW_CONFIG so they can be tuned from beta bug files without hunting through code.
 * Pure functions: no sim, no network, no clock.
 */

import type { HourRecord } from './types.ts'
import { HOUR_MS } from './time.ts'

const SOLID = /(SN|SG|PL|IC)/
/** Present-weather codes with snow, snow grains or ice pellets. */
export const hasSolidWx = (wx: string): boolean => SOLID.test(wx)

/** How wet snowy ground looks when snow is lying (Fewer / Normal / More). */
export type SnowPatches = 'fewer' | 'normal' | 'more'

export interface SnowConfig {
  /** Air temperature at or below this counts falling precipitation as snow, C. */
  snowBelowC: number
  /** Open-Meteo snow-to-water ratio: cm of snow per mm of water (about 7 cm per 10 mm). */
  openMeteoCmPerMm: number
  /** Snow depth below this, cm, counts as no lying snow. */
  lyingMinCm: number
  /** Density of fresh snow (water per unit depth). */
  densityNew: number
  /** Density of settled snow (water per unit depth). */
  densityOld: number
  /** Days for fresh snow density to rise smoothly to settled snow density. */
  densityDays: number
  /** Melt per degree of pavement temperature above 0 C, mm per C per day. */
  meltRateMmPerCDay: number
  /** Freeze rate per degree of pavement temperature below 0 C, mm per hour per C. */
  freezeRateMmPerCH: number
  /** Step down (Fewer) or up (More) from the model's ground value while snow lies. */
  patchNudge: number
  /** Ground value for More on frozen snowy ground when the model says 0 (picked in the EFHK daylight look check). */
  patchFloor: number
  /** Maximum shift applied to the weather's pavement temperature from (sim air - weather air), C. */
  liveCorrectionMaxC: number
  /** Sim air further than this from the weather's air is not this airport's (right after a move the sim still shows the last airport's), C. */
  liveMismatchMaxC: number
}

/** Single settings block for all Real Snow numbers (tunable from beta bug files). */
export const SNOW_CONFIG: SnowConfig = {
  snowBelowC: 1.5,
  openMeteoCmPerMm: 0.7,
  lyingMinCm: 1,
  densityNew: 0.1,
  densityOld: 0.3,
  densityDays: 3,
  meltRateMmPerCDay: 6,
  freezeRateMmPerCH: 0.2,
  patchNudge: 0.3,
  patchFloor: 3.3,
  liveCorrectionMaxC: 5,
  liveMismatchMaxC: 15
}

/** Snow density (water per unit depth): rises smoothly from fresh (0.1) to settled (0.3) over densityDays. */
export function snowDensity(hoursSinceSnow: number | null, cfg: SnowConfig = SNOW_CONFIG): number {
  if (hoursSinceSnow === null || !Number.isFinite(hoursSinceSnow)) return cfg.densityOld
  const spanH = Math.max(1, cfg.densityDays * 24)
  const f = Math.min(1, Math.max(0, hoursSinceSnow / spanH))
  return cfg.densityNew + (cfg.densityOld - cfg.densityNew) * f
}

/** Water stored in lying snow, mm (0 when depth is unknown or below lyingMinCm). */
export function snowStoreMm(depthCm: number | null, hoursSinceSnow: number | null, cfg: SnowConfig = SNOW_CONFIG): number {
  if (depthCm === null || !Number.isFinite(depthCm) || depthCm < cfg.lyingMinCm) return 0
  return depthCm * 10 * snowDensity(hoursSinceSnow, cfg)
}

/** Water melted from snow/ice over dtH hours at pavementC, capped at availableMm. */
export function meltMm(pavementC: number, dtH: number, availableMm: number, cfg: SnowConfig = SNOW_CONFIG): number {
  if (!(pavementC > 0) || !(dtH > 0) || !(availableMm > 0)) return 0
  return Math.min(availableMm, ((pavementC * cfg.meltRateMmPerCDay) / 24) * dtH)
}

/** Liquid water frozen onto the pavement as ice over dtH hours at pavementC (mm). */
export function freezeMm(pavementC: number, dtH: number, cfg: SnowConfig = SNOW_CONFIG): number {
  if (!(pavementC < 0) || !(dtH > 0)) return 0
  return -pavementC * cfg.freezeRateMmPerCH * dtH
}

/**
 * Applies the pilot's "Wet patches on snow" choice to a calculated ground value (0 to 10) while snow lies:
 * - Normal: unchanged (the model's value).
 * - Fewer: small step down (-patchNudge, never below 0).
 * - More: max(value + patchNudge, patchFloor) while snow lies (so faint wet patches stay visible without a sudden jump).
 */
export function applySnowPatches(value: number, snowLying: boolean, patches: SnowPatches, cfg: SnowConfig = SNOW_CONFIG): number {
  if (!snowLying || patches === 'normal') return value
  if (patches === 'fewer') return Math.round(Math.max(0, value - cfg.patchNudge) * 100) / 100
  return Math.round(Math.min(10, Math.max(value + cfg.patchNudge, cfg.patchFloor)) * 100) / 100
}

/** Above this height AGL, the aircraft's air temperature is not the airport's surface air temperature. */
export const LIVE_PAVEMENT_MAX_AGL_FT = 500

/**
 * The air temperature to use for the airport: the sim's near the ground, or the weather's when the sim's cannot be the
 * airport's (high up, or more than liveMismatchMaxC away: right after a move the sim still shows the last airport's air).
 */
export function airportAirC(
  modelAirC: number | null,
  simAirC: number,
  cfg: SnowConfig = SNOW_CONFIG,
  surface?: { onGround: boolean; aglFt: number }
): number {
  if (modelAirC === null || !Number.isFinite(modelAirC)) return simAirC
  const nearGround = !surface || surface.onGround || surface.aglFt <= LIVE_PAVEMENT_MAX_AGL_FT
  return nearGround && Math.abs(simAirC - modelAirC) <= cfg.liveMismatchMaxC ? simAirC : modelAirC
}

/**
 * Live pavement temperature for the once-a-second loop: takes the model's pavement temperature shifted by
 * (sim air - weather air), capped at +-liveCorrectionMaxC. Only applies the live air shift on the ground or
 * below 500 ft AGL so cold air at cruise/descent altitude does not pull a thawing arrival below freezing, and only
 * when the sim air can be this airport's (see airportAirC).
 */
export function livePavementC(
  modelPavementC: number | null,
  modelAirC: number | null,
  simAirC: number,
  cfg: SnowConfig = SNOW_CONFIG,
  surface?: { onGround: boolean; aglFt: number }
): number {
  const nearGround = !surface || surface.onGround || surface.aglFt <= LIVE_PAVEMENT_MAX_AGL_FT
  if (modelPavementC === null || !Number.isFinite(modelPavementC)) return airportAirC(modelAirC, simAirC, cfg, surface)
  if (!nearGround || modelAirC === null || !Number.isFinite(modelAirC)) return modelPavementC
  // a sim air that cannot be this airport's (still the last airport's after a move) does not move the pavement
  if (Math.abs(simAirC - modelAirC) > cfg.liveMismatchMaxC) return modelPavementC
  const shift = Math.max(-cfg.liveCorrectionMaxC, Math.min(cfg.liveCorrectionMaxC, simAirC - modelAirC))
  return modelPavementC + shift
}

/** Rain or drizzle falling in the sim: bit 4 (rain) wins even below freezing, keeping freezing rain as rain. */
export const isSimRain = (r: { precipState: number; rateMmH: number }): boolean =>
  r.rateMmH >= 0.03 && (r.precipState & 4) !== 0

/** Snow falling in the sim: bit 8 (snow), or not rain (bit 4) while air is at or below snowBelowC. */
export const isSimSnow = (r: { precipState: number; rateMmH: number; tempC: number }, cfg: SnowConfig = SNOW_CONFIG): boolean =>
  r.rateMmH >= 0.03 && !isSimRain(r) && ((r.precipState & 8) !== 0 || r.tempC <= cfg.snowBelowC)

export interface SnowChip {
  label: string
  value: string
  accent?: boolean
}

export interface SnowStatus {
  mode: 'none' | 'no-data' | 'frozen' | 'freezing' | 'snowing' | 'thawing' | 'manual'
  /** Badge shown under the ring (plain ASCII, dual units), or empty when no snow is lying. */
  badge: string
  melting: boolean
  /** Top-right tag on the ground card showing which feature is working. */
  featureTag: 'Real Wet Ground' | 'Real Snow' | 'Real Snow + Real Wet Ground'
  /** Tailored headline for snow states; null uses the normal Real Wet Ground headline. */
  headline: string | null
  /** Tailored one-sentence explanation; null uses the normal reason line. */
  sentence: string | null
  /** Four chips for snow states; null uses the normal Real Wet Ground chips. */
  chips: SnowChip[] | null
  depthCm: number | null
  airC: number | null
  pavementC: number | null
  simWantedWet: boolean
}

export interface SnowStatusInput {
  airport: string | null
  realSnow: 'on' | 'off'
  paused: boolean
  manualLook: 'auto' | 'dry' | 'damp' | 'wet' | 'soaked'
  ground: number
  want: number | null
  puddles: number | null
  depthCm: number | null
  snowDataMissing: boolean
  airC: number
  pavementC: number
  meltMmH: number
  snowing: boolean
  snowRateMmH: number
  simWantedWet: boolean
  reason: string
}

const fmtDepth = (cm: number): string => {
  const c = cm < 10 ? cm.toFixed(1).replace(/\.0$/, '') : String(Math.round(cm))
  const inches = (cm / 2.54).toFixed(1)
  return `${c} cm / ${inches} in`
}

const fmtTemp = (c: number): string => {
  const rc = Math.round(c)
  const rf = Math.round((c * 9) / 5 + 32)
  return `${rc > 0 ? '+' : ''}${rc} C / ${rf} F`
}

/** Builds the plain-ASCII tablet status block for Real Snow + Real Wet Ground. */
export function buildSnowStatus(i: SnowStatusInput, cfg: SnowConfig = SNOW_CONFIG): SnowStatus {
  const lying = i.depthCm !== null && i.depthCm >= cfg.lyingMinCm
  const depthText = lying ? fmtDepth(i.depthCm!) : ''
  const thawing = lying && (i.pavementC > 0 || i.meltMmH > 0.01)
  // Keep the ring badge on one line; the headline and Snow chip say when snow is melting
  const badge = lying ? `Snow ${depthText}` : ''
  const place = i.airport ?? 'this airport'

  if (i.paused || i.realSnow === 'off') {
    return {
      mode: 'none',
      badge: '',
      melting: false,
      featureTag: 'Real Wet Ground',
      headline: null,
      sentence: null,
      chips: null,
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  if (i.manualLook !== 'auto') {
    if (!lying) {
      return {
        mode: 'manual',
        badge: '',
        melting: false,
        featureTag: 'Real Wet Ground',
        headline: null,
        sentence: null,
        chips: null,
        depthCm: i.depthCm,
        airC: i.airC,
        pavementC: i.pavementC,
        simWantedWet: false
      }
    }
    return {
      mode: 'manual',
      badge,
      melting: thawing,
      featureTag: 'Real Wet Ground',
      headline: `Held at ${i.manualLook}`,
      sentence: `Ground look is set to ${i.manualLook} by hand, overriding Real Snow. Pick Auto to follow the weather again.`,
      chips: [
        { label: 'Snow', value: depthText, accent: true },
        { label: 'Temp', value: fmtTemp(i.airC) },
        { label: 'Ground look', value: `${i.manualLook} (by hand)` },
        { label: 'Real Snow', value: 'overridden' }
      ],
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  if (i.snowing) {
    const intensity = i.snowRateMmH >= 2.5 ? 'snow, heavy' : i.snowRateMmH >= 0.8 ? 'snow, moderate' : 'snow, light'
    const heldAt = (i.want ?? i.ground).toFixed(1)
    if (i.pavementC > 0) {
      return {
        mode: 'snowing',
        badge,
        melting: true,
        featureTag: 'Real Snow + Real Wet Ground',
        headline: 'Snowing on warm pavement',
        sentence: `Snow is falling at ${place} onto warm pavement (${Math.round(i.pavementC)} C), so it melts on contact and wets the ground.`,
        chips: [
          { label: 'Falling', value: intensity, accent: true },
          { label: 'Pavement', value: fmtTemp(i.pavementC) },
          { label: 'Melts on contact', value: 'yes', accent: true },
          { label: 'Ground', value: i.ground.toFixed(1) }
        ],
        depthCm: i.depthCm,
        airC: i.airC,
        pavementC: i.pavementC,
        simWantedWet: i.simWantedWet
      }
    }
    return {
      mode: 'snowing',
      badge,
      melting: false,
      featureTag: 'Real Snow',
      headline: 'Snowing, new snow settling',
      sentence: `Falling snow is not counted as rain. The sim keeps wetting the ground, so Evaporate holds it at ${heldAt}.`,
      chips: [
        { label: 'Falling', value: intensity, accent: true },
        { label: 'Counted as rain', value: 'no' },
        { label: 'Sim wanted', value: i.simWantedWet ? 'wet' : 'dry', accent: i.simWantedWet },
        { label: 'Held at', value: heldAt }
      ],
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: i.simWantedWet
    }
  }

  if (i.snowDataMissing && !lying) {
    return {
      mode: 'no-data',
      badge: '',
      melting: false,
      featureTag: 'Real Wet Ground',
      headline: null,
      sentence: `${i.reason ? `${i.reason} ` : ''}No snow depth data is available for ${place}, so Real Wet Ground works as normal.`,
      chips: null,
      depthCm: null,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  if (!lying) {
    return {
      mode: 'none',
      badge: '',
      melting: false,
      featureTag: 'Real Wet Ground',
      headline: null,
      sentence: null,
      chips: null,
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  if (thawing) {
    const meltLook = i.ground >= 6 ? 'puddles' : i.ground >= 3.7 ? 'wet' : i.ground >= 3 ? 'damp' : 'starting'
    const big = typeof i.puddles === 'number' && i.puddles >= 0.1 ? `${Math.round(i.puddles * 100)}% left` : i.ground >= 4 ? 'forming' : 'none'
    return {
      mode: 'thawing',
      badge,
      melting: true,
      featureTag: 'Real Snow + Real Wet Ground',
      headline: 'Thawing, slush and puddles',
      sentence: `Snow at ${place} is melting at ${fmtTemp(i.airC)}. The melt water makes the ground wet, then it dries the normal way.`,
      chips: [
        { label: 'Snow', value: `${depthText}, melting`, accent: true },
        { label: 'Temp', value: fmtTemp(i.airC) },
        { label: 'Melt water', value: meltLook, accent: true },
        { label: 'Big puddles', value: big }
      ],
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  if (i.ground >= 2.5) {
    return {
      mode: 'freezing',
      badge,
      melting: false,
      featureTag: 'Real Snow',
      headline: 'Snow with a few wet patches',
      sentence: `${place} has ${depthText} of snow at ${fmtTemp(i.airC)}. Evaporate keeps a few wet patches on the pavement so it looks real.`,
      chips: [
        { label: 'Snow', value: depthText, accent: true },
        { label: 'Temp', value: fmtTemp(i.airC) },
        { label: 'Pavement', value: `${Math.round(i.pavementC)} C` },
        { label: 'Ground kept at', value: i.ground.toFixed(1) }
      ],
      depthCm: i.depthCm,
      airC: i.airC,
      pavementC: i.pavementC,
      simWantedWet: false
    }
  }

  return {
    mode: 'frozen',
    badge,
    melting: false,
    featureTag: 'Real Snow',
    headline: 'Snow, dry and powdery',
    sentence: `${place} has ${depthText} of snow at ${fmtTemp(i.airC)} (pavement ${Math.round(i.pavementC)} C). Evaporate keeps the ground dry so the snow shows.`,
    chips: [
      { label: 'Snow', value: depthText, accent: true },
      { label: 'Temp', value: fmtTemp(i.airC) },
      { label: 'Falling', value: 'nothing' },
      { label: 'Ground', value: 'Kept dry' }
    ],
    depthCm: i.depthCm,
    airC: i.airC,
    pavementC: i.pavementC,
    simWantedWet: false
  }
}

export interface SnowReport {
  level: 'none' | 'frozen' | 'snowfall' | 'cover'
  /** Snow lying on the ground, cm, when the weather model says. */
  depthCm: number | null
  /** Plain-words message, empty when there is nothing to say. */
  words: string
}

/**
 * What the weather says about snow and ice at one airport at one moment.
 * `hasWater` says whether the ground model thinks there is liquid water on the ground (rain not yet dried).
 */
export function snowReport(icao: string, hours: readonly HourRecord[], atMs: number, hasWater: boolean): SnowReport {
  if (hours.length === 0) return { level: 'none', depthCm: null, words: '' }
  const now = hours.find((h) => h.end >= atMs) ?? hours[hours.length - 1]!
  const depthCm = now.snowDepthCm
  const recent = hours.filter((h) => h.end > atMs - 24 * HOUR_MS && h.end <= atMs + HOUR_MS)
  const snowedCm = recent.reduce((a, h) => a + h.snowCm, 0)
  const snowReported = recent.some((h) => hasSolidWx(h.wx) && h.tempC <= SNOW_CONFIG.snowBelowC)
  const cold = now.tempC <= 0
  const t = `${Math.round(now.tempC)} °C`
  if (depthCm !== null && depthCm >= SNOW_CONFIG.lyingMinCm) {
    return {
      level: 'cover',
      depthCm,
      words: `There is probably snow on the ground at ${icao} (the weather model says about ${depthCm < 10 ? depthCm.toFixed(1) : Math.round(depthCm)} cm, ${t} there). Evaporate does not change snow: the ground will look the way the sim draws it, and no wet-ground effects are added there.`
    }
  }
  if (snowedCm >= 0.2 || snowReported) {
    return {
      level: 'snowfall',
      depthCm,
      words: `It snowed at ${icao} within the last day (${t} there). Evaporate does not change snow or melt it: it only works on rain water, so it adds nothing for the snow.`
    }
  }
  if (cold && hasWater) {
    return {
      level: 'frozen',
      depthCm,
      words: `It is at or below freezing at ${icao} (${t}), so water on the ground would be ice or frost, and nothing dries until it thaws. Evaporate still shows that water as damp or wet ground.`
    }
  }
  return { level: 'none', depthCm, words: '' }
}
