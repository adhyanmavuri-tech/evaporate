/**
 * Reads a SimBrief flight plan (the JSON v2 file from simbrief.com/api/xml.fetcher.php?...&json=v2) and says whether it
 * is the plan for the flight the aircraft is about to fly.
 *
 * It reads only what the ground calculator needs: the airports (departure, destination, alternates) with position and
 * height, and the times (out, off, on, in, block, taxi, time to the alternate). Nothing about the pilot is read or kept.
 */

import { distanceKm } from './geo.ts'
import { HOUR_MS, parseClock, parseIso } from './time.ts'
import type { AirportRef, LatLon } from './types.ts'

// ------------------------------------------------------------------------------------- who the plan is looked up for

/**
 * What a pilot may give as their SimBrief name or Pilot ID: letters, digits, spaces, dots, dashes and underscores, up to 40
 * characters (extra spaces are squeezed together). An empty text means none. Null when it is anything else.
 */
export function cleanSimbriefName(text: string): string | null {
  const name = text.trim().replace(/\s+/g, ' ')
  return name === '' || /^[A-Za-z0-9 ._-]{1,40}$/.test(name) ? name : null
}

/** The address of a pilot's latest plan: a number is the Pilot ID (SimBrief's account page shows it), anything else the user name. */
export const simbriefUrl = (who: string): string =>
  `https://www.simbrief.com/api/xml.fetcher.php?${/^\d{1,7}$/.test(who) ? 'userid' : 'username'}=${encodeURIComponent(who)}&json=v2`

/**
 * What to tell the pilot when the plan could not be fetched or read. SimBrief answers "error 400" for a name or Pilot ID it
 * does not know (seen live, 2 Dec 2026), which says little; any other message is kept as it is.
 */
export const planProblem = (message: string): string =>
  /answered with an error \(400\)/.test(message)
    ? 'SimBrief has no plan for that name or Pilot ID. Check how it is written, and that you have made a plan in SimBrief.'
    : message

export interface PlanAirport extends AirportRef {
  elevationFt: number | null
  runway: string | null
  /** Hours from UTC as SimBrief prints it, such as -3 or 1. */
  timezoneHours: number | null
  metar: string | null
}

export interface PlanAlternate extends PlanAirport {
  /** Time from the destination to this alternate, seconds. */
  eteSeconds: number | null
  distanceNm: number | null
}

export interface PlanTimes {
  schedOut: number | null
  schedOff: number | null
  schedOn: number | null
  schedIn: number | null
  estOut: number | null
  estOff: number | null
  estOn: number | null
  estIn: number | null
  taxiOutSeconds: number | null
  taxiInSeconds: number | null
  enrouteSeconds: number | null
}

export interface Plan {
  /** Airline code and flight number, such as DLH505. */
  flight: string | null
  aircraft: string | null
  /** When the plan was made, ms. */
  generatedMs: number
  origin: PlanAirport
  destination: PlanAirport
  alternates: PlanAlternate[]
  times: PlanTimes
  /** Planned block time (out to in), seconds. */
  blockSeconds: number
}

type Json = Record<string, unknown>
const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x)
const str = (x: unknown): string | null => (typeof x === 'string' && x.trim() !== '' ? x.trim() : null)
const num = (x: unknown): number | null => {
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN
  return Number.isFinite(n) ? n : null
}

/** A time SimBrief wrote: ISO text (JSON v2) or Unix seconds (older files). */
function timeMs(x: unknown): number | null {
  const s = str(x)
  if (s === null) return null
  if (/^\d{9,11}$/.test(s)) return Number(s) * 1000
  try {
    return parseIso(s)
  } catch {
    return null
  }
}

function airport(x: unknown, what: string): PlanAirport {
  if (!isObj(x)) throw new Error(`The plan has no ${what} airport. Is this a SimBrief plan in JSON v2 format?`)
  const icao = str(x.icao_code)
  const lat = num(x.pos_lat)
  const lon = num(x.pos_long)
  if (!icao || lat === null || lon === null) throw new Error(`The ${what} airport in the plan has no code or no position.`)
  const elevationFt = num(x.elevation)
  return {
    icao: icao.toUpperCase(),
    name: str(x.name) ?? undefined,
    lat,
    lon,
    elevationM: elevationFt === null ? undefined : Math.round(elevationFt * 0.3048),
    elevationFt,
    runway: str(x.plan_rwy),
    timezoneHours: num(x.timezone),
    metar: str(x.metar)
  }
}

/** Reads a SimBrief JSON v2 plan (text or already parsed). Throws a plain-words Error when it is not one. */
export function parseSimbrief(input: unknown): Plan {
  let j: unknown = input
  if (typeof input === 'string') {
    try {
      j = JSON.parse(input)
    } catch {
      throw new Error('That file is not a SimBrief plan: it is not JSON. Fetch it with &json=v2 at the end of the address.')
    }
  }
  if (!isObj(j)) throw new Error('That is not a SimBrief plan.')
  // a name or Pilot ID SimBrief does not know comes back as a short answer with no plan in it
  const answer = isObj(j.fetch) ? str(j.fetch.status) : null
  if (answer !== null && answer.toLowerCase() !== 'success' && !isObj(j.origin)) {
    throw new Error(`SimBrief answered "${answer.replace(/^error:\s*/i, '')}". If that says the user is unknown, check the SimBrief name or Pilot ID.`)
  }
  const origin = airport(j.origin, 'departure')
  const destination = airport(j.destination, 'destination')
  const rawAlt = Array.isArray(j.alternate) ? j.alternate : isObj(j.alternate) ? [j.alternate] : []
  const alternates: PlanAlternate[] = rawAlt
    .filter((a) => isObj(a) && str(a.icao_code))
    .map((a) => {
      const o = a as Json
      return { ...airport(o, 'alternate'), eteSeconds: parseClock(o.ete), distanceNm: num(o.distance) }
    })
  const t = isObj(j.times) ? j.times : {}
  const params = isObj(j.params) ? j.params : {}
  const generatedMs = timeMs(params.time_generated)
  if (generatedMs === null) throw new Error('The plan does not say when it was made (params.time_generated), so I cannot tell whether it is today\'s.')
  const times: PlanTimes = {
    schedOut: timeMs(t.sched_out),
    schedOff: timeMs(t.sched_off),
    schedOn: timeMs(t.sched_on),
    schedIn: timeMs(t.sched_in),
    estOut: timeMs(t.est_out),
    estOff: timeMs(t.est_off),
    estOn: timeMs(t.est_on),
    estIn: timeMs(t.est_in),
    taxiOutSeconds: parseClock(t.taxi_out),
    taxiInSeconds: parseClock(t.taxi_in),
    enrouteSeconds: parseClock(t.est_time_enroute) ?? parseClock(t.sched_time_enroute)
  }
  const blockSeconds =
    (times.schedOut !== null && times.schedIn !== null ? (times.schedIn - times.schedOut) / 1000 : null) ??
    parseClock(t.sched_block) ??
    (times.estOut !== null && times.estIn !== null ? (times.estIn - times.estOut) / 1000 : null) ??
    parseClock(t.est_block) ??
    (times.enrouteSeconds !== null ? times.enrouteSeconds + (times.taxiOutSeconds ?? 0) + (times.taxiInSeconds ?? 0) : null)
  if (blockSeconds === null || !(blockSeconds > 0)) throw new Error('The plan has no usable flight time (block time), so I cannot tell when the aircraft will arrive.')
  const general = isObj(j.general) ? j.general : {}
  const flight = `${str(general.icao_airline) ?? ''}${str(general.flight_number) ?? ''}` || null
  return { flight, aircraft: isObj(j.aircraft) ? str(j.aircraft.icaocode) : null, generatedMs, origin, destination, alternates, times, blockSeconds }
}

export interface PlanCheckOptions {
  /** Where the aircraft is, if known. */
  position?: LatLon | null
  /** The real time now, ms. */
  nowMs: number
  /** Plans older than this are not used. */
  maxAgeHours?: number
  /** The plan's departure airport must be this close to the aircraft, km. */
  maxDistanceKm?: number
  /** When the position is not known, behave as if the aircraft were at the departure airport (the command line does this). */
  assumeAtOrigin?: boolean
}

export interface PlanCheck {
  use: boolean
  ageHours: number
  distanceKm: number | null
  /** Plain-words reasons, ready to show. */
  reasons: string[]
}

/** The rule: a plan is used only if its departure airport is where the aircraft is (within about 10 km) and it is under about 12 hours old. */
export function checkPlan(plan: Plan, o: PlanCheckOptions): PlanCheck {
  const maxAge = o.maxAgeHours ?? 12
  const maxKm = o.maxDistanceKm ?? 10
  const ageHours = (o.nowMs - plan.generatedMs) / HOUR_MS
  const km = o.position ? distanceKm(o.position, plan.origin) : null
  const reasons: string[] = []
  const name = plan.flight ? `${plan.flight}, ` : ''
  const route = `${plan.origin.icao} to ${plan.destination.icao}`
  let ok = true
  if (ageHours > maxAge) {
    ok = false
    reasons.push(`The plan (${name}${route}) is ${ageHours < 48 ? `${Math.round(ageHours)} hours` : `${Math.round(ageHours / 24)} days`} old and I only use plans under ${maxAge} hours old.`)
  } else if (ageHours < -1) {
    ok = false
    reasons.push(`The plan says it was made ${Math.round(-ageHours)} hours in the future, so the clock or the file is wrong.`)
  }
  if (km !== null) {
    if (km > maxKm) {
      ok = false
      reasons.push(`The plan starts at ${plan.origin.icao}, ${Math.round(km).toLocaleString('en-US')} km from the aircraft; I only use a plan whose departure airport is within ${maxKm} km.`)
    }
  } else if (!o.assumeAtOrigin) {
    ok = false
    reasons.push('I do not know where the aircraft is, so I cannot tell that the plan is for this airport.')
  } else {
    reasons.push(`The aircraft position was not given, so I assumed it is at ${plan.origin.icao}.`)
  }
  if (ok) reasons.unshift(`Using the SimBrief plan ${name}${route}${plan.alternates.length ? `, alternate ${plan.alternates.map((a) => a.icao).join(' and ')}` : ''}.`)
  return { use: ok, ageHours, distanceKm: km, reasons }
}
