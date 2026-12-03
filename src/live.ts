/**
 * The live checks: small pure functions for when the sim is running. They only look at numbers the app has already read from
 * the sim (read only); nothing here talks to the sim. The rule they serve: if rain is really falling at the airport now, the
 * sim's own rain wins. The calculator adds nothing, and starts the drying clock when that rain stops.
 */

import type { GroundSample } from './types.ts'
import { DEFAULT_PARAMS, rainStep, type GroundParams } from './wetness.ts'

/** One reading of the sim's own weather at the aircraft. */
export interface LiveSample {
  /** Seconds on any clock: only differences matter. */
  t: number
  /** The sim's wet-surface value: 0 normal, 1 wet, 2 icy, 3 snow. */
  condition: number
  /** The sim's precipitation state: 2 none, 4 rain, 8 snow. */
  precipState: number
  /** Rain rate, mm per hour. */
  rateMmH: number
  onGround: boolean
  tempC: number
  windKt: number
  inCloud: boolean
}

const LINE =
  /^\[\+\s*(\d+)s \d{2}:\d{2}:\d{2}\]\s+(?:first|same|CHANGE)\s+condition=(\d)\(\w+\) surfaceType=\d+ precip=(\d)\(\w+\) rate=([\d.]+) onGround=(\d) onRunway=\d gs=[\d.]+kt temp=(-?[\d.]+)C wind=(\d+)kt@\d+ vis=\d+m inCloud=(\d)/

/** Reads the log the read-only probe wrote (fixtures/surface-log-2026-11-23.txt). Lines that are not readings are skipped. */
export function parseProbeLog(text: string): LiveSample[] {
  const out: LiveSample[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line)
    if (!m) continue
    out.push({
      t: Number(m[1]),
      condition: Number(m[2]),
      precipState: Number(m[3]),
      rateMmH: Number(m[4]),
      onGround: m[5] === '1',
      tempC: Number(m[6]),
      windKt: Number(m[7]),
      inCloud: m[8] === '1'
    })
  }
  return out
}

/** Is it really raining at the aircraft right now? The rain state must say rain and the rate must be more than a few drops. */
export function isRaining(s: Pick<LiveSample, 'precipState' | 'rateMmH'>, minRateMmH = 0.1): boolean {
  return s.precipState === 4 && s.rateMmH >= minRateMmH
}

/** The decision, in plain words: when real rain falls, the sim's own rain wins and the calculator adds nothing. */
export function simRainWins(s: Pick<LiveSample, 'precipState' | 'rateMmH'>): { wins: boolean; words: string } {
  if (isRaining(s)) return { wins: true, words: `It is raining in the sim now (${s.rateMmH.toFixed(1)} mm an hour), so the sim's own rain wets the ground and nothing is added.` }
  if (s.precipState === 4) return { wins: false, words: 'The sim says rain but almost none is falling at the aircraft (a gap in the cloud), so the sim\'s rain is not counted yet.' }
  return { wins: false, words: 'It is not raining in the sim.' }
}

/** The ground after the sim's own rain has fallen at `rateMmH` for `seconds`: the rain wets it like any other rain. */
export function groundWithLiveRain(sample: GroundSample, rateMmH: number, seconds: number, params: GroundParams = DEFAULT_PARAMS): GroundSample {
  const next = rainStep({ wet: sample.wet, filmMm: sample.filmMm, puddleMm: sample.puddleMm, ...(sample.deepMm !== undefined ? { deepMm: sample.deepMm } : {}) }, (rateMmH * seconds) / 3600, params)
  const deep = next.deepMm !== undefined && params.deepMm > 0 ? { deep: next.deepMm / params.deepMm } : {}
  return { ...sample, ...next, ...deep, puddle: params.puddleMm > 0 ? next.puddleMm / params.puddleMm : 0, rainMmH: rateMmH }
}

/** "Did it take?": after a soak started at `fromT`, did the sim's ground read wet within `withinSeconds`? */
export function didItTake(samples: readonly LiveSample[], fromT: number, withinSeconds = 60): { took: boolean; afterSeconds: number | null; words: string } {
  const hit = samples.find((s) => s.t > fromT && s.t <= fromT + withinSeconds && s.condition === 1)
  if (hit) {
    const afterSeconds = hit.t - fromT
    return { took: true, afterSeconds, words: `The sim's ground read wet ${afterSeconds} seconds after the rain began, so the soak took.` }
  }
  return { took: false, afterSeconds: null, words: `The sim's ground did not read wet within ${withinSeconds} seconds, so the soak probably did not take.` }
}

/** What the rain tracker remembers between readings. */
export interface RainWatch {
  raining: boolean
  /** When the rain began, or null. */
  since: number | null
  /** When it stopped, or null while it is still raining or has not rained. */
  stoppedAt: number | null
  lastT: number | null
  lastRateMmH: number
  /** Rain that fell since tracking began, mm. */
  totalMm: number
}

export const NEW_WATCH: RainWatch = { raining: false, since: null, stoppedAt: null, lastT: null, lastRateMmH: 0, totalMm: 0 }

/** The rain tracker: feed it readings in order; it says when rain starts and stops and adds up the rain that fell. */
export function watchRain(w: RainWatch, s: LiveSample): { state: RainWatch; event: 'rain-started' | 'rain-stopped' | null } {
  const now = isRaining(s)
  const dt = w.lastT === null ? 0 : Math.max(0, s.t - w.lastT)
  const rate = now ? s.rateMmH : 0
  const mm = w.totalMm + (((w.lastRateMmH + rate) / 2) * dt) / 3600
  let state: RainWatch = { ...w, lastT: s.t, lastRateMmH: rate, totalMm: mm }
  let event: 'rain-started' | 'rain-stopped' | null = null
  if (now && !w.raining) {
    state = { ...state, raining: true, since: s.t, stoppedAt: null }
    event = 'rain-started'
  } else if (!now && w.raining) {
    state = { ...state, raining: false, stoppedAt: s.t }
    event = 'rain-stopped'
  }
  return { state, event }
}
