/**
 * Turns the ground at each airport into a recipe the sim helper can act on.
 *
 * THE RULE: every airport's wetness comes from THAT airport's own rain history and forecast at the time the aircraft will be
 * there. Nothing is skipped or capped because of the airport before it. The recipe only says what each airport NEEDS:
 *  - the target (wet share, puddle share, and the matching sim wetness),
 *  - whether reaching it from the previous airport's state means only DRYING (nobody sees it) or WETTING (needs a short burst
 *    of matched rain at a quiet moment), how much, and the window of time in which it has to happen.
 * For drying it also offers the two ways to do it (timed release steps, or one slow global DrySpeed) and says which it would take.
 * For wetting it does not choose a method: it only passes on the standard burst numbers in case the app uses them.
 *
 * Pure: no clock, no network, no sim.
 */

import type { AirportRef, GroundSample } from './types.ts'
import { HOUR_MS, MINUTE_MS, formatLocal, toIso, words } from './time.ts'
import { rainWords } from './history.ts'
import { BIG_PUDDLE_MIN, FOG_NOTE_MM, lookOf, type Look } from './wetness.ts'
import { DEFAULT_SIM, drySpeedText, matchLook, releaseSeconds, slowDrySpeed, type SimCalibration } from './sim.ts'
import type { SnowReport } from './snow.ts'

export type LegRole = 'departure' | 'destination' | 'alternate' | 'other'

/** What the ground calculation found for one airport at one time (made by flight.ts). */
export interface LegGround {
  role: LegRole
  airport: AirportRef
  /** When the aircraft will be there, ms. */
  atMs: number
  sample: GroundSample
  /** The ground at later moments after `atMs`, oldest first (about every half hour). */
  timeline: GroundSample[]
  timezone: string | null
  lastRain: { endMs: number; mm: number } | null
  /** Rain in the three days before, mm. */
  rain3DaysMm: number
  /** Water fog and mist left in the day before, mm (since 1.2.3; absent or 0: none, as in the calculator's own model). */
  fogDayMm?: number
  /** Inches first, as at American airports. */
  inches: boolean
  /** Whether the airport's own rain gauge decided the rain amounts. */
  gauge: boolean
  snow: SnowReport | null
  /** Plain-words remarks about the data. */
  notes: string[]
  /** It is raining in the sim at this airport now (departure only): the sim's own rain wins. */
  simRain?: boolean
}

export interface Window {
  from: string
  to: string
  minutes: number
}

export interface DryingStep {
  at: string
  /** Minutes after the start of the window. */
  atMinutes: number
  /** Seconds of DrySpeed 0.001. */
  releaseSeconds: number
}

export interface Need {
  /** none = nothing to do, hold = the ground stays as it is, drying = only drier, wetting = needs more water. */
  kind: 'none' | 'hold' | 'drying' | 'wetting'
  /** The state this airport is reached from. */
  from: { icao: string | null; at: string; simWetness: number; note: string }
  toSimWetness: number
  /** to minus from, in the sim's wetness: negative = drying. */
  change: number
  /** When the change has to happen: between the previous airport's time and this airport's time. */
  window: Window
  /** Drying only: seconds of DrySpeed 0.001 that do all of it. */
  releaseSeconds?: number
  /** Drying only: the two ways, and which one it would take. Unseen by the pilot. */
  drying?: {
    suggested: 'steps' | 'slow'
    steps: DryingStep[]
    /** One DrySpeed for the whole window. Only if the sim accepts a typed value far below 0.001 (untested). */
    slow: { drySpeed: number; text: string; note: string } | null
  }
  /** Wetting only: the standard burst, for the app to use or not. The method and the moment are the app's choice. */
  ifBurst?: { wetSpeed: number; seconds: number; atRainRateMmH: number; thenReleaseSeconds: number; oncePerFlightLoad: true }
  words: string
}

export interface Later {
  at: string
  atLocal: string
  wetShare: number
  puddleShare: number
  /** Share of the big puddles' depth left then; absent when the model has no big puddles. */
  deepShare?: number
  /** Water still lying on the ground then, mm. */
  filmMm: number
  /** Water standing in the puddle pockets then, mm. */
  puddleMm?: number
  /** Liquid rain falling in that hour, mm per hour. */
  rainMmH?: number
  /** Pavement temperature then, C (when the heat-memory model is used). */
  pavementC?: number | null
  /** Air temperature of that hour, C. */
  airC?: number
  /** Water stored in lying snow then, mm (Real Snow only). */
  snowMm?: number
  /** Water frozen as ice on the pavement then, mm (Real Snow only). */
  iceMm?: number
  /** Melt rate then, mm per hour (Real Snow only). */
  meltMmH?: number
  simWetness: number
  change: 'drying' | 'wetting' | 'hold'
  /** For drying: seconds of DrySpeed 0.001 since the step before. */
  releaseSeconds?: number
}

export interface LegRecipe {
  role: LegRole
  icao: string
  name: string | null
  at: string
  atLocal: string
  /** dry, wet, frozen (water would be ice: no ground work), sim-rain (the sim's own rain is falling now). */
  mode: 'dry' | 'wet' | 'frozen' | 'sim-rain'
  ground: {
    wetShare: number
    puddleShare: number
    /** Share of the big puddles' depth left; absent when the model has no big puddles. */
    deepShare?: number
    filmMm: number
    puddleMm: number
    /** Depth of the water in the big puddles, mm; absent when the model has none. */
    deepMm?: number
    dryingMmPerHour: number
    /** Liquid rain falling now, mm per hour. */
    rainMmH?: number
    frozen: boolean
    /** Pavement temperature now, C (when the heat-memory model is used). */
    pavementC?: number | null
    /** Air temperature now, C. */
    airC?: number
    /** Water stored in lying snow now, mm (Real Snow only). */
    snowMm?: number
    /** Water frozen as ice on the pavement now, mm (Real Snow only). */
    iceMm?: number
    /** Melt rate now, mm per hour (Real Snow only). */
    meltMmH?: number
    look: Look
    lastRain: { endedAt: string; hoursBefore: number; mm: number } | null
  }
  target: {
    wetShare: number
    puddleShare: number
    /** The sim wetness to aim for (1 = soaked, a standard burst leaves about 0.65, 0 = dry). */
    simWetness: number
    simShows: { film: number; puddle: number }
    /** How far the sim's look is from the wanted one (0 = same). The sim dries puddles last, so both cannot always be matched. */
    matchError: number
  }
  need: Need
  /** What the ground does at this airport after the aircraft arrives, from its own forecast. */
  later: Later[]
  snow: SnowReport | null
  words: string
}

export interface Recipe {
  version: 1
  status: 'ok' | 'asleep'
  simTime: string
  generatedAt: string
  source: { kind: 'simbrief' | 'airport' | 'position' | 'icao-eta'; reasons: string[] }
  legs: LegRecipe[]
  /** The sim facts the numbers use, so the app can see what they rest on. */
  calibration: { fullDrySeconds: number; wetAfterBurst: number; burstSeconds: number; burstRainRateMmH: number; tinyDrySpeedAccepted: boolean }
  messages: string[]
  words: string
}

export interface BuildInput {
  simMs: number
  nowMs: number
  /** In the order the aircraft meets them: departure, destination, alternate; or one airport. */
  legs: LegGround[]
  source: Recipe['source']
  cal?: SimCalibration
  /** The ground the first airport is reached from. Default: the sim's ground at load, taken as dry. */
  previous?: { icao: string | null; atMs: number; simWetness: number; note: string }
}

/** A time for the words: local to the airport when its zone is known, otherwise UTC. */
const at = (ms: number, tz: string | null): string => (tz ? `${formatLocal(ms, tz)} local` : formatLocal(ms, null))
const round = (x: number, d = 2): number => Math.round(x * 10 ** d) / 10 ** d
const pct = (x: number): string => `${Math.round(x * 100)}%`
const calibrationOf = (cal: SimCalibration): Recipe['calibration'] => ({
  fullDrySeconds: cal.fullDrySeconds,
  wetAfterBurst: cal.wetAfterBurst,
  burstSeconds: cal.burst.seconds,
  burstRainRateMmH: cal.burst.rainRateMmH,
  tinyDrySpeedAccepted: cal.tinyDrySpeed
})

/** A recipe that says the calculator is asleep, and why. */
export function asleepRecipe(simMs: number, nowMs: number, source: Recipe['source'], why: string, cal: SimCalibration = DEFAULT_SIM): Recipe {
  return { version: 1, status: 'asleep', simTime: toIso(simMs), generatedAt: toIso(nowMs), source, legs: [], calibration: calibrationOf(cal), messages: [why], words: why }
}

/** The share of puddles the sim's look has to match: the pockets, or the big puddles when those hold more. */
const puddlesOf = (s: Pick<GroundSample, 'puddle' | 'deep'>): number => Math.max(s.puddle, s.deep ?? 0)

/** Nothing left to show: no wet patches, no puddles in the pockets, and no big puddles worth the name. */
const isDry = (s: Pick<GroundSample, 'wet' | 'puddle' | 'deep'>): boolean => s.wet < 0.05 && s.puddle < 0.05 && (s.deep ?? 0) < BIG_PUDDLE_MIN

function modeOf(leg: LegGround): LegRecipe['mode'] {
  const s = leg.sample
  if (leg.simRain) return 'sim-rain'
  if (isDry(s)) return 'dry'
  if (s.frozen) return 'frozen'
  return 'wet'
}

function targetOf(leg: LegGround, mode: LegRecipe['mode'], cal: SimCalibration): LegRecipe['target'] {
  if (mode === 'dry' || mode === 'frozen') {
    return { wetShare: mode === 'dry' ? round(leg.sample.wet) : 0, puddleShare: mode === 'dry' ? round(leg.sample.puddle) : 0, simWetness: 0, simShows: { film: 0, puddle: 0 }, matchError: 0 }
  }
  if (mode === 'sim-rain') {
    return { wetShare: 1, puddleShare: 1, simWetness: cal.wetAfterBurst, simShows: { film: 1, puddle: 1 }, matchError: 0 }
  }
  const m = matchLook({ wet: leg.sample.wet, puddle: puddlesOf(leg.sample) }, cal)
  return { wetShare: round(leg.sample.wet), puddleShare: round(leg.sample.puddle), simWetness: round(m.w, 3), simShows: { film: round(m.film), puddle: round(m.puddle) }, matchError: round(m.error) }
}

/** Both ways to dry from one sim wetness to a lower one between two moments. */
function dryingOptions(from: number, to: number, startMs: number, endMs: number, cal: SimCalibration): NonNullable<Need['drying']> {
  const total = releaseSeconds(from, to, cal)
  const n = Math.max(1, Math.ceil(total / 20))
  const steps: DryingStep[] = Array.from({ length: n }, (_, i) => {
    const at = startMs + ((endMs - startMs) * (i + 0.5)) / n
    return { at: toIso(Math.round(at)), atMinutes: round((at - startMs) / MINUTE_MS, 1), releaseSeconds: round(total / n, 1) }
  })
  const windowSeconds = (endMs - startMs) / 1000
  const slow =
    windowSeconds >= 60
      ? {
          drySpeed: slowDrySpeed(from, to, windowSeconds, cal),
          text: drySpeedText(slowDrySpeed(from, to, windowSeconds, cal)),
          note: 'One DrySpeed for the whole window, set before it starts. Needs the sim to accept a typed value far below 0.001, which is untested.'
        }
      : null
  return { suggested: cal.tinyDrySpeed && slow ? 'slow' : 'steps', steps, slow }
}

function needOf(
  leg: LegGround,
  target: LegRecipe['target'],
  prev: { icao: string | null; atMs: number; simWetness: number; note: string },
  mode: LegRecipe['mode'],
  cal: SimCalibration
): Need {
  const to = target.simWetness
  const change = round(to - prev.simWetness, 3)
  const from = { icao: prev.icao, at: toIso(prev.atMs), simWetness: round(prev.simWetness, 3), note: prev.note }
  const windowEnd = Math.max(leg.atMs, prev.atMs)
  const window: Window = { from: toIso(prev.atMs), to: toIso(windowEnd), minutes: round((windowEnd - prev.atMs) / MINUTE_MS, 1) }
  const local = (ms: number): string => at(ms, leg.timezone)
  const icao = leg.airport.icao
  const before = prev.icao ?? 'the sim\'s ground at load'
  const windowPhrase =
    windowEnd - prev.atMs < MINUTE_MS
      ? `at ${local(windowEnd)}${leg.role === 'departure' && prev.icao === null ? ' (at the gate, before the flight)' : ''}`
      : `between ${local(prev.atMs)} and ${local(windowEnd)}`
  const base = { from, toSimWetness: to, change, window }

  if (mode === 'sim-rain') {
    return { kind: 'none', ...base, words: `It is raining in the sim at ${icao} now, so the sim's own rain wets the ground and nothing is added. When the rain stops the ground dries as the weather there allows.` }
  }
  if (mode === 'frozen') {
    return { kind: 'none', ...base, words: `The water at ${icao} would be ice, so no ground work is planned there.` }
  }
  if (Math.abs(change) <= cal.tolerance) {
    if (to <= cal.tolerance) return { kind: 'none', ...base, words: `${icao} should be dry and so is the ground before it: nothing to do.` }
    return { kind: 'hold', ...base, words: `${icao} needs about the same ground as ${before}: it only has to be held, with no change.` }
  }
  if (change < 0) {
    const total = releaseSeconds(prev.simWetness, to, cal)
    const drying = dryingOptions(prev.simWetness, to, prev.atMs, windowEnd, cal)
    return {
      kind: 'drying',
      ...base,
      releaseSeconds: round(total, 1),
      drying,
      words: `Compared with ${before}, the ground at ${icao} is DRIER. That is only drying, which nobody sees, and it can happen at any time ${windowPhrase} (about ${Math.round(total)} seconds of release in all).`
    }
  }
  const ifBurst = {
    wetSpeed: cal.burst.wetSpeed,
    seconds: cal.burst.seconds,
    atRainRateMmH: cal.burst.rainRateMmH,
    thenReleaseSeconds: round(releaseSeconds(cal.wetAfterBurst, to, cal), 1),
    oncePerFlightLoad: true as const
  }
  const where = prev.icao === null ? 'The sim\'s ground starts dry at load and' : `Compared with ${before},`
  return {
    kind: 'wetting',
    ...base,
    ifBurst,
    words: `${where} the ground at ${icao} should be WETTER, so it needs water added. That takes a short burst of rain at a quiet moment ${windowPhrase}; the app decides when and how.`
  }
}

function laterOf(leg: LegGround, startW: number, cal: SimCalibration): Later[] {
  const out: Later[] = []
  let before = startW
  for (const s of leg.timeline) {
    const frozenDry = s.frozen || isDry(s)
    const w = frozenDry ? 0 : matchLook({ wet: s.wet, puddle: puddlesOf(s) }, cal).w
    const d = w - before
    const change: Later['change'] = Math.abs(d) <= cal.tolerance ? 'hold' : d < 0 ? 'drying' : 'wetting'
    const later: Later = {
      at: toIso(s.t),
      atLocal: formatLocal(s.t, leg.timezone),
      wetShare: round(s.wet),
      puddleShare: round(s.puddle),
      ...(s.deep !== undefined ? { deepShare: round(s.deep) } : {}),
      filmMm: round(s.filmMm, 3),
      puddleMm: round(s.puddleMm, 3),
      ...(s.rainMmH > 0 ? { rainMmH: round(s.rainMmH, 2) } : {}),
      ...(s.pavementC !== null ? { pavementC: round(s.pavementC, 2) } : {}),
      ...(s.airC !== undefined ? { airC: round(s.airC, 2) } : {}),
      ...(s.snowMm !== undefined ? { snowMm: round(s.snowMm, 2) } : {}),
      ...(s.iceMm !== undefined ? { iceMm: round(s.iceMm, 2) } : {}),
      ...(s.meltMmH !== undefined ? { meltMmH: round(s.meltMmH, 3) } : {}),
      simWetness: round(w, 3),
      change
    }
    if (change === 'drying') later.releaseSeconds = round(releaseSeconds(before, w, cal), 1)
    if (change !== 'hold') before = w
    out.push(later)
  }
  return out
}

/** Whether big puddles still stand in the low spots (only when the model has them). */
const bigPuddles = (g: LegRecipe['ground']): boolean => (g.deepShare ?? 0) >= BIG_PUDDLE_MIN

/** A sentence about the big puddles, when there are any. */
const bigPuddleNote = (g: LegRecipe['ground']): string => (bigPuddles(g) ? ` The big puddles in the low spots are about ${pct(g.deepShare ?? 0)} of their full depth.` : '')

const LOOK_PHRASE: Record<Look, (g: LegRecipe['ground']) => string> = {
  dry: () => 'the ground should be dry.',
  damp: (g) => `the ground should be damp: about ${pct(g.wetShare)} of it is still wet.`,
  wet: (g) => `the ground should be wet: about ${pct(g.wetShare)} of it is wet, with hardly any puddles.`,
  'puddles left': (g) =>
    g.puddleShare < 0.1 && bigPuddles(g)
      ? `the pavement is mostly dry again, but big puddles are still standing in the low spots (about ${pct(g.deepShare ?? 0)} of their full depth).`
      : `the ground is mostly drying out but puddles are left in the low spots (about ${pct(g.puddleShare)} full).${bigPuddleNote(g)}`,
  'wet with puddles': (g) => `the ground should be wet with puddles: about ${pct(g.wetShare)} of it is wet and the puddles are about ${pct(g.puddleShare)} full.${bigPuddleNote(g)}`
}

function legWords(leg: LegGround, mode: LegRecipe['mode'], ground: LegRecipe['ground']): string {
  const where = `${leg.airport.icao}${leg.airport.name ? ` (${leg.airport.name})` : ''}, ${at(leg.atMs, leg.timezone)}`
  const lead = leg.role === 'departure' ? 'Departure ' : leg.role === 'destination' ? 'Destination ' : leg.role === 'alternate' ? 'Alternate ' : ''
  const parts: string[] = []
  parts.push(`${lead}${where}: ${mode === 'sim-rain' ? 'it is raining in the sim now, so the ground is wet from the sim\'s own rain.' : mode === 'frozen' ? 'the air is at or below freezing, so water on the ground would be ice.' : LOOK_PHRASE[ground.look](ground)}`)
  if (leg.lastRain) {
    parts.push(`It last rained ${at(leg.lastRain.endMs, leg.timezone)} (${rainWords(leg.lastRain.mm, leg.inches)} in that hour), ${words(leg.atMs - leg.lastRain.endMs)} before.`)
  } else if (leg.rain3DaysMm < 0.25) {
    parts.push('There was no measurable rain in the days before.')
  }
  if (leg.rain3DaysMm >= 0.25) parts.push(`In the three days before it rained ${rainWords(leg.rain3DaysMm, leg.inches)} in all.`)
  if ((leg.fogDayMm ?? 0) >= FOG_NOTE_MM) parts.push(`Fog or mist in the last day has left a thin film of ${ground.frozen ? 'frost or water' : 'water'} on the ground.`)
  if (ground.dryingMmPerHour > 0 && (ground.wetShare >= 0.05 || ground.puddleShare >= 0.05 || bigPuddles(ground))) {
    parts.push(`The weather is drying it ${ground.dryingMmPerHour < 0.05 ? 'very slowly' : ground.dryingMmPerHour < 0.2 ? 'slowly' : ground.dryingMmPerHour < 0.5 ? 'at a fair pace' : 'quickly'} just then (${ground.dryingMmPerHour.toFixed(2)} mm of water an hour).`)
  }
  return parts.join(' ')
}

/** Builds the recipe: each airport's own target, and what reaching it from the one before means. */
export function buildRecipe(input: BuildInput): Recipe {
  const cal = input.cal ?? DEFAULT_SIM
  const messages: string[] = [...input.source.reasons]
  const legs: LegRecipe[] = []
  let prev = input.previous ?? { icao: null, atMs: input.simMs, simWetness: 0, note: 'The sim\'s ground at load is taken as dry unless the sim is raining.' }
  // an alternate is reached from the destination's ground, not from another alternate
  let beforeAlternates = prev
  for (const leg of input.legs) {
    const from = leg.role === 'alternate' ? beforeAlternates : prev
    const mode = modeOf(leg)
    const target = targetOf(leg, mode, cal)
    const s = leg.sample
    const ground: LegRecipe['ground'] = {
      wetShare: round(s.wet),
      puddleShare: round(s.puddle),
      ...(s.deep !== undefined ? { deepShare: round(s.deep) } : {}),
      filmMm: round(s.filmMm, 3),
      puddleMm: round(s.puddleMm, 3),
      ...(s.deep !== undefined ? { deepMm: round(s.deepMm ?? 0, 3) } : {}),
      dryingMmPerHour: round(s.evapMmH),
      ...(s.rainMmH > 0 ? { rainMmH: round(s.rainMmH, 2) } : {}),
      frozen: s.frozen,
      ...(s.pavementC !== null ? { pavementC: round(s.pavementC, 2) } : {}),
      ...(s.airC !== undefined ? { airC: round(s.airC, 2) } : {}),
      ...(s.snowMm !== undefined ? { snowMm: round(s.snowMm, 2) } : {}),
      ...(s.iceMm !== undefined ? { iceMm: round(s.iceMm, 2) } : {}),
      ...(s.meltMmH !== undefined ? { meltMmH: round(s.meltMmH, 3) } : {}),
      look: lookOf(s),
      lastRain: leg.lastRain ? { endedAt: toIso(leg.lastRain.endMs), hoursBefore: round((leg.atMs - leg.lastRain.endMs) / HOUR_MS, 1), mm: round(leg.lastRain.mm) } : null
    }
    const need = needOf(leg, target, from, mode, cal)
    const text = legWords(leg, mode, ground)
    legs.push({
      role: leg.role,
      icao: leg.airport.icao,
      name: leg.airport.name ?? null,
      at: toIso(leg.atMs),
      atLocal: formatLocal(leg.atMs, leg.timezone),
      mode,
      ground,
      target,
      need,
      later: laterOf(leg, target.simWetness, cal),
      snow: leg.snow,
      words: `${text} ${need.words}`
    })
    messages.push(`${text} ${need.words}`)
    if (leg.snow?.words) messages.push(leg.snow.words)
    for (const n of leg.notes) messages.push(`${leg.airport.icao}: ${n}`)
    if (target.matchError > 0.25 && mode === 'wet') {
      messages.push(`${leg.airport.icao}: the sim dries puddles last, so it cannot show exactly this mix of film and puddles; the closest look is used.`)
    }
    // the next airport is reached from this one's target, whatever the previous one needed
    if (leg.role !== 'alternate') {
      prev = { icao: leg.airport.icao, atMs: leg.atMs, simWetness: target.simWetness, note: `The ground planned for ${leg.airport.icao}.` }
      beforeAlternates = prev
    }
  }
  return { version: 1, status: 'ok', simTime: toIso(input.simMs), generatedAt: toIso(input.nowMs), source: input.source, legs, calibration: calibrationOf(cal), messages, words: messages.join('\n\n') }
}
