/**
 * Advisory Runway Condition Code (ICAO GRF / TALPA RCAM: 6 down to 1) derived from Evaporate's physical ground model
 * and live sim precipitation, for both grooved (or PFC) and non-grooved runways.
 *
 * Shown on the cockpit tablet so pilots can enter realistic runway conditions into aircraft EFB performance calculators
 * (e.g. PMDG, Fenix, Boeing OPT, Airbus FlySmart). Advisory only: MSFS 2024 does not expose a per-runway friction API.
 *
 * Pure functions: no sim, no network, no clock.
 */

import type { HeldLook } from './control/choices.ts'
import { SNOW_CONFIG } from './snow.ts'
import { BIG_PUDDLE_MIN } from './wetness.ts'

export type RwyccCode = 1 | 2 | 3 | 4 | 5 | 6

export interface RunwaySide {
  /** ICAO GRF / TALPA Runway Condition Code (6 = dry down to 1 = ice). */
  code: RwyccCode
  /** Formatted 3-third code as shown on ATIS / SNOWTAM / EFBs, e.g. "5/5/5". */
  codeText: string
  /** Standard braking action name ("Dry", "Good", "Good-Med", "Medium", "Med-Poor", "Poor"). */
  braking: string
  /** Surface condition label for aircraft EFB performance calculators. */
  surface: string
}

export interface RwyccStatus {
  /** Airport ICAO this condition applies to (current airport, or SimBrief destination while cruising). */
  airport: string | null
  /** True when showing the planned destination while cruising away from airports. */
  isDestination?: boolean
  /** Grooved or porous friction course (PFC) runway. */
  grooved: RunwaySide
  /** Non-grooved (smooth) runway. */
  nonGrooved: RunwaySide
  /** Short plain-words explanation of why this code was chosen. */
  note: string
}

export interface RwyccConfig {
  /** Minimum precipitation rate (mm/h) that counts as active falling rain or snow. */
  activePrecipMmH: number
  /** Moderate rain threshold (METAR RA), mm/h: non-grooved runways build >3 mm standing water. */
  moderateRainMmH: number
  /** Heavy rain threshold (METAR +RA), mm/h: grooved runways also exceed 3 mm standing water. */
  heavyRainMmH: number
  /** Downpour threshold, mm/h: deep standing water (6 mm) even on grooved runways. */
  downpourRainMmH: number
  /** Standing puddle depth (mm) after rain stops that still keeps non-grooved runways at >3 mm standing water. */
  standingPuddleMm: number
  /** Minimum visual ground value (0 to 10) for standing puddles after rain stops to still read >3 mm on non-grooved. */
  standingGroundMin: number
  /** Minimum visual ground value (0 to 10) that counts as damp/wet. */
  wetGroundMin: number
  /** Minimum water film (mm) that counts as damp/wet. */
  wetFilmMm: number
  /** Frozen rainwater thickness (mm) that forms an ice sheet (below this counts as thin frost = RWYCC 5). */
  iceSheetMm: number
  /** Refrozen ice thickness (mm) that overrides lying snow as ice. */
  iceOverSnowMm: number
  /** Air temperature (C) at or below which compacted snow is RWYCC 4 instead of 3 (ICAO RCAM = -15 C). */
  coldCompactedMaxC: number
  /** Melt rate (mm/h) that turns thawing snow into >3 mm slush (RWYCC 2). */
  slushMeltMmH: number
  /** Puddle depth (mm) while thawing snow lies that indicates >3 mm slush (RWYCC 2). */
  slushPuddleMm: number
  /** Visual ground value (0 to 10) while thawing snow lies that indicates >3 mm slush (RWYCC 2). */
  slushGroundMin: number
  /** Falling snow rate (mm/h water equiv) on warm pavement (> 0 C) that builds >3 mm slush (RWYCC 2). */
  heavyWetSnowMmH: number
}

/** Single settings block for all Runway Condition Code thresholds. */
export const RWYCC_CONFIG: RwyccConfig = {
  activePrecipMmH: 0.03,
  moderateRainMmH: 2.5,
  heavyRainMmH: 7.6,
  downpourRainMmH: 15,
  standingPuddleMm: 3.0,
  standingGroundMin: 7.0,
  wetGroundMin: 3.0,
  wetFilmMm: 0.015,
  iceSheetMm: 0.2,
  iceOverSnowMm: 0.5,
  coldCompactedMaxC: -15,
  slushMeltMmH: 0.8,
  slushPuddleMm: 1.5,
  slushGroundMin: 5.0,
  heavyWetSnowMmH: 1.5
}

export interface RwyccInput {
  airport: string | null
  isDestination?: boolean
  realSnow: 'on' | 'off'
  paused: boolean
  manualLook: 'auto' | HeldLook
  ground: number | null
  /** Current water film on the pavement, mm. */
  filmMm: number
  /** Current standing puddle pocket depth, mm. */
  puddleMm: number
  /** Big puddles share left (0 to 1), or null when none/off. */
  puddles: number | null
  /** Active liquid rain rate, mm/h (0 when not raining). */
  rainMmH: number
  /** True when snow is actively falling. */
  snowing: boolean
  /** Active snowfall rate, mm/h water equivalent (0 when not snowing). */
  snowRateMmH: number
  /** Lying snow depth from weather model, cm (null when unknown). */
  depthCm: number | null
  /** Water stored in lying snow, mm. */
  snowMm: number
  /** Water frozen onto the pavement as ice, mm. */
  iceMm: number
  /** Active melt rate from snow/ice, mm/h. */
  meltMmH: number
  /** Airport air temperature, C (null when unknown). */
  airC: number | null
  /** Airport pavement temperature, C (null when unknown). */
  pavementC: number | null
}

const BRAKING: Record<RwyccCode, string> = {
  6: 'Dry',
  5: 'Good',
  4: 'Good-Med',
  3: 'Medium',
  2: 'Med-Poor',
  1: 'Poor'
}

const side = (code: RwyccCode, surface: string): RunwaySide => ({
  code,
  codeText: `${code}/${code}/${code}`,
  braking: BRAKING[code],
  surface
})

const pack = (
  input: Pick<RwyccInput, 'airport' | 'isDestination'>,
  grooved: RunwaySide,
  nonGrooved: RunwaySide,
  note: string
): RwyccStatus => ({
  airport: input.airport,
  ...(input.isDestination ? { isDestination: true } : {}),
  grooved,
  nonGrooved,
  note
})

/**
 * Computes advisory grooved and non-grooved Runway Condition Codes (ICAO GRF / RCAM) from Evaporate's current state.
 * Returns null when Evaporate is paused or no flight ground reading is available.
 */
export function buildRwycc(input: RwyccInput, cfg: RwyccConfig = RWYCC_CONFIG): RwyccStatus | null {
  if (input.paused || input.ground === null) return null

  if (input.manualLook !== 'auto') {
    if (input.manualLook === 'dry') return pack(input, side(6, 'Dry'), side(6, 'Dry'), 'Ground look held dry by hand.')
    if (input.manualLook === 'damp') return pack(input, side(5, 'Wet'), side(5, 'Wet'), 'Ground look held damp by hand.')
    if (input.manualLook === 'wet') return pack(input, side(5, 'Wet'), side(5, 'Wet'), 'Ground look held wet by hand.')
    return pack(input, side(5, 'Wet'), side(2, 'Standing Water (3 mm)'), 'Ground look held soaked by hand.')
  }

  const effAirC = input.airC ?? input.pavementC ?? 10
  const effPavC = input.pavementC ?? input.airC ?? 10
  const raining = input.rainMmH >= cfg.activePrecipMmH
  const activeSnow = input.snowing && input.snowRateMmH >= cfg.activePrecipMmH
  const realSnowOn = input.realSnow === 'on'
  const snowLying = realSnowOn && ((input.depthCm !== null && input.depthCm >= SNOW_CONFIG.lyingMinCm) || input.snowMm > 0)

  // 1. Freezing rain: liquid rain falling onto freezing air or pavement glazes both runway types with ice
  if (raining && (effAirC <= 0 || effPavC <= 0)) {
    const ice = side(1, 'Ice')
    return pack(input, ice, ice, 'Freezing rain forms ice on the runway.')
  }

  // 2. Ice sheet from frozen standing water (overrides lying snow only when thick refrozen ice is present)
  if (realSnowOn && effPavC <= 0 && ((!snowLying && input.iceMm >= cfg.iceSheetMm) || (snowLying && input.iceMm >= cfg.iceOverSnowMm))) {
    const ice = side(1, 'Ice')
    return pack(input, ice, ice, 'Frozen standing water forms ice on the runway.')
  }

  // 3. Active snowfall
  if (activeSnow) {
    if (effPavC > 0) {
      if (input.snowRateMmH >= cfg.heavyWetSnowMmH || input.puddleMm >= cfg.slushPuddleMm || input.ground >= cfg.slushGroundMin) {
        const slush = side(2, 'Slush (6 mm)')
        return pack(input, slush, slush, 'Snow melting on warm pavement builds slush.')
      }
      const wetSnow = side(3, 'Wet Snow (>3 mm)')
      return pack(input, wetSnow, wetSnow, 'Falling snow on warm pavement leaves wet snow.')
    }
    if (effAirC <= cfg.coldCompactedMaxC) {
      const compacted = side(4, 'Compacted Snow')
      return pack(input, compacted, compacted, 'Cold snowfall at or below -15 C compacts on the runway.')
    }
    const drySnow = side(3, 'Dry Snow')
    return pack(input, drySnow, drySnow, 'Active snowfall leaves loose dry snow on the runway.')
  }

  // 4. Lying snow (Real Snow On)
  if (snowLying) {
    const thawing = effPavC > 0 && (input.meltMmH > 0 || input.ground >= 3.7 || input.puddleMm >= 0.3)
    if (thawing) {
      if (input.meltMmH >= cfg.slushMeltMmH || input.puddleMm >= cfg.slushPuddleMm || input.ground >= cfg.slushGroundMin) {
        const slush = side(2, 'Slush (6 mm)')
        return pack(input, slush, slush, 'Thawing snow leaves slush and standing melt water.')
      }
      const wetSnow = side(3, 'Wet Snow (>3 mm)')
      return pack(input, wetSnow, wetSnow, 'Thawing snow leaves wet snow on the runway.')
    }
    if (effAirC <= cfg.coldCompactedMaxC) {
      const compacted = side(4, 'Compacted Snow')
      return pack(input, compacted, compacted, 'Compacted snow at or below -15 C.')
    }
    const drySnow = side(3, 'Dry Snow')
    return pack(input, drySnow, drySnow, 'Snow lying on the airport above -15 C.')
  }

  // 5. Active liquid rain (above freezing) — grooved vs. non-grooved drainage matters most here
  if (raining) {
    if (input.rainMmH >= cfg.heavyRainMmH) {
      const deep = side(2, 'Standing Water (6 mm)')
      return pack(input, deep, deep, 'Heavy rain overwhelms drainage on both grooved and non-grooved runways.')
    }
    if (input.rainMmH >= cfg.moderateRainMmH || input.puddleMm >= cfg.standingPuddleMm) {
      return pack(input, side(5, 'Wet'), side(2, 'Standing Water (3 mm)'), 'Moderate rain: grooves drain it; non-grooved runways hold standing water.')
    }
    const wet = side(5, 'Wet')
    return pack(input, wet, wet, 'Light rain: runway drainage keeps water under 3 mm.')
  }

  // 6. Thin frost (light frozen moisture below ice-sheet threshold, e.g. freezing fog)
  if (realSnowOn && effPavC <= 0 && input.iceMm > 0) {
    const frost = side(5, 'Frost')
    return pack(input, frost, frost, 'Thin frost on freezing pavement.')
  }

  // 7. Standing water right after a heavy storm (drains off crowned/grooved runways first)
  if (input.puddleMm >= cfg.standingPuddleMm && input.ground >= cfg.standingGroundMin) {
    return pack(input, side(5, 'Wet'), side(2, 'Standing Water (3 mm)'), 'Standing water still draining off non-grooved pavement.')
  }

  // 8. Wet, damp, or big puddles remaining in low spots (runway itself has water <= 3 mm)
  const bigPuddles = input.puddles !== null && input.puddles >= BIG_PUDDLE_MIN
  if (input.ground >= cfg.wetGroundMin || input.filmMm >= cfg.wetFilmMm || bigPuddles) {
    const wet = side(5, 'Wet')
    return pack(input, wet, wet, 'Runway is wet or damp with water under 3 mm.')
  }

  // 9. Dry
  const dry = side(6, 'Dry')
  return pack(input, dry, dry, 'Runway is dry.')
}
