/**
 * What the sim does with the ground, in numbers the calculator can use. Everything here was measured by hand on one PC
 * (MSFS 2024, 23 Nov 2026) or is an assumption said as such. Change it here when later tests say otherwise.
 *
 * The sim keeps ONE wetness value for the whole scene, from 1 (just soaked) down to 0 (dry):
 *  - Rain at WetSpeed 1 raises it fast. A solid cloud layer gave about 10 mm of rain an hour every time.
 *  - DrySpeed 0 holds it for as long as you like; DrySpeed 0.001 (the lowest the slider goes above 0) lowers it.
 *  - What the eye sees does not fall in a straight line: the film of water and the puddles hold their look at first, the
 *    thin film goes before the puddles, and the puddles go last.
 */

export interface LookPoint {
  /** The sim's wetness, 1 = soaked, 0 = dry. */
  w: number
  /** Share of the wet film the eye still sees, 0 to 1. */
  film: number
  /** Share of the puddles the eye still sees, 0 to 1. */
  puddle: number
}

export interface SimCalibration {
  /** Soaked to dry at DrySpeed 0.001, seconds. MEASURED: 38 to 42 s after a full soak (30 s after a very long one, 22 to 29 s after short soaks). */
  fullDrySeconds: number
  /** The sim's wetness right after the nominal burst. ASSUMED 0.65: a 5 s burst needs 22 to 29 s to dry again, and 0.65 x 40 s = 26 s. */
  wetAfterBurst: number
  burst: {
    wetSpeed: number
    /** MEASURED: 4 to 6 s at about 10 mm/h gives a full wet look with puddles. */
    seconds: number
    rainRateMmH: number
    minSeconds: number
    maxSeconds: number
  }
  /** The DrySpeed that releases the held water. MEASURED: the lowest the slider goes above 0. */
  releaseDrySpeed: number
  /** What the eye sees at each wetness. ASSUMED from three timings: no change for the first 18 of 38 s, puddles shrinking at about 27 s, the film going before the puddles. */
  look: LookPoint[]
  /** How much the film and the puddles count when the two cannot both be matched. */
  weights: { film: number; puddle: number }
  /** Shorter releases than this are not worth a visit to the tool window, seconds. */
  minReleaseSeconds: number
  /** A change in the sim's wetness smaller than this is treated as no change. */
  tolerance: number
  /** Looks whose distance from the wanted one is within this of the best count as equally good (the wettest is taken). */
  lookTolerance: number
  /** Whether the sim accepts a typed DrySpeed far below 0.001. UNTESTED. */
  tinyDrySpeed: boolean
}

export const DEFAULT_SIM: SimCalibration = {
  fullDrySeconds: 40,
  wetAfterBurst: 0.65,
  burst: { wetSpeed: 1, seconds: 5, rainRateMmH: 10, minSeconds: 2, maxSeconds: 12 },
  releaseDrySpeed: 0.001,
  look: [
    { w: 0, film: 0, puddle: 0 },
    { w: 0.1, film: 0.06, puddle: 0.35 },
    { w: 0.29, film: 0.5, puddle: 0.9 },
    { w: 0.53, film: 1, puddle: 1 },
    { w: 1, film: 1, puddle: 1 }
  ],
  weights: { film: 0.6, puddle: 0.4 },
  minReleaseSeconds: 1.5,
  tolerance: 0.04,
  lookTolerance: 0.03,
  tinyDrySpeed: false
}

/** What the eye sees at a given sim wetness (straight lines between the points of the table). */
export function lookAtWetness(w: number, cal: SimCalibration = DEFAULT_SIM): { film: number; puddle: number } {
  const t = cal.look
  if (w <= t[0]!.w) return { film: t[0]!.film, puddle: t[0]!.puddle }
  for (let i = 1; i < t.length; i++) {
    const a = t[i - 1]!
    const b = t[i]!
    if (w <= b.w) {
      const f = (w - a.w) / (b.w - a.w)
      return { film: a.film + (b.film - a.film) * f, puddle: a.puddle + (b.puddle - a.puddle) * f }
    }
  }
  const last = t[t.length - 1]!
  return { film: last.film, puddle: last.puddle }
}

export interface LookMatch {
  /** The sim wetness to aim for. When several give the same look, the wettest is taken (it needs the least release). */
  w: number
  /** What the sim will show at that wetness. */
  film: number
  puddle: number
  /** How far the sim's look is from the wanted one, 0 (same) to about 0.7 (very different). */
  error: number
}

/**
 * The sim wetness whose look is closest to the wanted wet share and puddle share. Looks that are almost as close (within
 * `cal.lookTolerance`) count as the same, and the wettest of them is taken, because it needs the least release.
 */
export function matchLook(target: { wet: number; puddle: number }, cal: SimCalibration = DEFAULT_SIM): LookMatch {
  if (target.wet <= 0.001 && target.puddle <= 0.001) return { w: 0, film: 0, puddle: 0, error: 0 }
  const steps = 260
  const at = (i: number): LookMatch => {
    const w = cal.wetAfterBurst * (1 - i / steps)
    const look = lookAtWetness(w, cal)
    const error = Math.sqrt(cal.weights.film * (look.film - target.wet) ** 2 + cal.weights.puddle * (look.puddle - target.puddle) ** 2)
    return { w, film: look.film, puddle: look.puddle, error }
  }
  let min = Infinity
  for (let i = 0; i <= steps; i++) min = Math.min(min, at(i).error)
  for (let i = 0; i <= steps; i++) {
    const m = at(i)
    if (m.error <= min + cal.lookTolerance) return m
  }
  return at(0)
}

/** Seconds of DrySpeed 0.001 that take the sim from one wetness down to another. */
export const releaseSeconds = (from: number, to: number, cal: SimCalibration = DEFAULT_SIM): number => Math.max(0, from - to) * cal.fullDrySeconds

/** The seconds of rain at WetSpeed 1 for a burst, for the rain rate the sim is really giving (more rain, shorter burst). */
export function burstSecondsAt(rainRateMmH: number, cal: SimCalibration = DEFAULT_SIM): number {
  const raw = (cal.burst.seconds * cal.burst.rainRateMmH) / Math.max(rainRateMmH, 0.1)
  return Math.round(Math.min(cal.burst.maxSeconds, Math.max(cal.burst.minSeconds, raw)) * 10) / 10
}

/**
 * The one slow DrySpeed that lowers the sim's wetness from `from` to `to` over `seconds`. Only useful if the sim takes a typed
 * value far below 0.001 (UNTESTED). The sim lowers its wetness in a straight line, so the look follows the table between the two ends.
 */
export function slowDrySpeed(from: number, to: number, seconds: number, cal: SimCalibration = DEFAULT_SIM): number {
  return ((from - to) / Math.max(seconds, 1)) * cal.fullDrySeconds * cal.releaseDrySpeed
}

/** 3.6e-6 style text, because typing many zeros in the sim's slider drops some of them. */
export const drySpeedText = (d: number): string => d.toExponential(1).replace('e-', 'e-')
