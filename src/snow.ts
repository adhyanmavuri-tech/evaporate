/**
 * Snow and ice: a message only. Evaporate does not change snow, melt it or add it. The sim draws snow from its own weather,
 * and no setting for melting or snow depth was found. What this module does is tell the pilot what the weather says,
 * so that "wet ground" is not promised where the ground is really frozen or snowy.
 */

import type { HourRecord } from './types.ts'
import { HOUR_MS } from './time.ts'
import { hasSolidWx } from './history.ts'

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
  const snowReported = recent.some((h) => hasSolidWx(h.wx) && h.tempC <= 1.5)
  const cold = now.tempC <= 0
  const t = `${Math.round(now.tempC)} °C`
  if (depthCm !== null && depthCm >= 1) {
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
      words: `It is at or below freezing at ${icao} (${t}), so water on the ground would be ice or frost, and nothing dries. Evaporate does not make or remove ice: it leaves the ground to the sim.`
    }
  }
  return { level: 'none', depthCm, words: '' }
}
