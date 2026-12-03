/**
 * Evaporate, running: it reads the sim, works out from real weather what the ground should be at the airport you are
 * on, near or flying to, and sets the sim's ground to that directly: no rain, no Developer Mode. Real rain in the sim
 * is left to the sim and then held and dried by the weather. When it stops, the sim gets its own settings back.
 *
 *   node src/control/run.ts [--simbrief NAME] [--service] [--clock sim|real] [--seconds N] [--show VALUE (testing: this airport's ground)]
 *
 * --service is how the sim starts it: it waits for the sim and the flight instead of giving up.
 * The ground is set from the real weather of the real time (whatever time the sim shows). After that it dries by the
 * time passing in the sim ("dryingClock": "sim", the default) or by the real time ("dryingClock": "real").
 * settings.json (kept on this PC): { "simbrief": "NAME or Pilot ID", "dryingClock": "sim", "dryingSpeed": "normal",
 * "puddleLook": "damp", "uploadUrl": "", "reportsRepo": "" }. The tablet app changes simbrief, dryingClock, dryingSpeed
 * and puddleLook while this runs (see keeper.ts) and the file keeps them for the next start.
 * reportsRepo: a folder linked to your own GitHub repository; each flight's log, and a bug file if the mod fails, go
 * there with personal details taken out (see reports.ts).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { diskCache } from '../cache.ts'
import { defaultAirportIndex, recipeFor, weatherClockKey } from '../flight.ts'
import { distanceKm } from '../geo.ts'
import { createLog } from '../log.ts'
import { createFetchText } from '../net.ts'
import type { Recipe } from '../recipe.ts'
import { gatherBug, scrubber, share } from '../reports.ts'
import { checkPlan, parseSimbrief, planProblem, simbriefUrl, type Plan } from '../simbrief.ts'
import type { AirportRef } from '../types.ts'
import { ASPHALT, BIG_PUDDLE_MIN, CONCRETE, MOD_MODEL, type Surface } from '../wetness.ts'
import { choicesFromSettings, speedParams, type Choices, type DryingSpeed, type HeldLook, type PuddleLook } from './choices.ts'
import { carriedTarget, decide, decideHeld, decidePaused, dryingMoment, firstSet, followable, followClock, groundValue, isRain, lookupStale, NO_RAIN, rainPlace, rememberRain, SIM_DEFAULTS, targetAt, wasWiped, waterValue, type Decision, type DryingClock, type RainMemory, type Reading, type Settings, type Target } from './controller.ts'
import { startEngine, type Engine } from './engine.ts'
import { FlightLog } from './flightlog.ts'
import { createKeeper } from './keeper.ts'
import { connectSim, type SimLink } from './simlink.ts'
import { newStatus, serveStatus, STATUS_PORT } from './status.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const logFile = path.join(root, 'logs', 'evaporate-run.log')

const args = process.argv.slice(2)
const value = (name: string): string | undefined => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
let settings: { simbrief?: string; uploadUrl?: string; reportsRepo?: string; dryingClock?: string } = {}
try {
  settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^﻿/, ''))
} catch {
  // no settings file: only what is typed
}
const service = args.includes('--service')
const runSeconds = Number(value('--seconds') ?? Infinity)
const showValue = value('--show') === undefined ? undefined : Number(value('--show'))
/**
 * What the pilot has chosen (see choices.ts): the clock the ground dries by (sim time unless chosen otherwise), how big
 * puddles look, how fast it dries, on or off, and a held look. The first three come from settings.json (or --clock) and
 * are kept there; the tablet changes them while the mod runs.
 */
const choices: Choices = choicesFromSettings(settings)
if (value('--clock') !== undefined) choices.drying = value('--clock') === 'real' ? 'real' : 'sim'

const status = newStatus()
status.options = { ...choices }
status.drying = choices.drying
fs.mkdirSync(path.dirname(logFile), { recursive: true })
function say(text: string): void {
  const line = `${new Date().toTimeString().slice(0, 8)}  ${text}`
  console.log(line)
  fs.appendFileSync(logFile, `${line}\n`)
  status.log = [...status.log, line].slice(-8)
}

/** Cleans a report of personal details, the SimBrief name or Pilot ID included: every one used since the start. */
let clean = scrubber()
/**
 * What the tablet may change while this runs: the choices (see choices.ts) and the SimBrief name or Pilot ID the plan is
 * looked up for (from settings.json or --simbrief to begin with). What is worth keeping is kept in settings.json.
 */
const keeper = createKeeper({
  choices,
  status,
  file: path.join(root, 'settings.json'),
  say,
  simbrief: value('--simbrief') ?? settings.simbrief,
  names: (names) => {
    clean = scrubber({ names })
  }
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** A gap between two clocks, in plain words. */
const gapWords = (ms: number): string => {
  const hours = Math.abs(ms) / 3_600_000
  return hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours.toFixed(1)} hours`
}
const community = path.join(process.env.APPDATA ?? '', 'Microsoft Flight Simulator 2024', 'Packages', 'Community')

// Only the copy the sim itself starts (--service) sends anything: a test or a run by hand never publishes.

/** The flight just flown goes to your reports folder, cleaned of personal details. */
async function sendFlightLog(flight: FlightLog): Promise<void> {
  if (!settings.reportsRepo || !service) return
  const files = [flight.file, flight.reportFile]
    .filter((f) => fs.existsSync(f))
    .map((f) => ({ to: `logs/${path.basename(f)}`, text: fs.readFileSync(f, 'utf8') }))
  if (files.length === 0) return
  const done = await share(settings.reportsRepo, files, `Flight log ${path.basename(flight.file, '.jsonl').replace('flight-', '')}`, clean)
  say(`Flight log: ${done.words}`)
}

/** A bug file in your reports folder when the mod itself fails. */
async function sendBug(what: string): Promise<void> {
  if (!settings.reportsRepo || !service) return
  const file = gatherBug(root, community, what)
  const done = await share(settings.reportsRepo, [file], `Bug: ${what.split('\n')[0]!.slice(0, 60)}`, clean)
  say(`Bug file ${path.basename(file.to)}: ${done.words}`)
}

const fetchText = createFetchText({ say })
const deps = { fetchText, log: createLog({ write: () => {} }), cache: diskCache(path.join(root, 'logs', 'weather-cache')) }

/**
 * The mod's ground model (MOD_MODEL): the pavement keeps its heat, puddles need about 1.5 mm of rain (full at about 4 mm),
 * and heavy rain leaves big puddles in the low spots. The drying runs at the speed the pilot chose (half, normal, double).
 */
const modelFor = (surface: Surface, speed: DryingSpeed) => ({ ...MOD_MODEL, surface, ...speedParams(speed, MOD_MODEL.deepMaxMmH) })

/**
 * The ground at an airport from its own weather, as values the controller can follow. With a `weatherClock` the values after
 * the moment the ground was set follow the weather of the sim's time of day (see weatherByClock), on the same timeline.
 */
async function targetFor(airport: AirportRef, atMs: number, kind: Target['kind'], surface: Surface, weatherClock: DryingClock | null, how: { speed: DryingSpeed; puddles: PuddleLook }): Promise<{ target: Target | null; recipe: Recipe; puddles: Target['points'] }> {
  const recipe = await recipeFor(airport.icao, atMs, deps, { airport, role: kind === 'arrival' ? 'destination' : 'departure', ground: modelFor(surface, how.speed), weatherClock })
  const leg = recipe.legs[0]
  if (recipe.status !== 'ok' || !leg) return { target: null, recipe, puddles: [] }
  // `how` is what the pilot chose for the drying speed (in the model above) and for the look of the big puddles (in the values)
  const points = followable([
    { t: atMs, v: groundValue(leg.ground.wetShare, leg.ground.puddleShare, leg.ground.filmMm, leg.ground.deepShare, how.puddles) },
    ...leg.later.map((l) => ({ t: Date.parse(l.at), v: groundValue(l.wetShare, l.puddleShare, l.filmMm, l.deepShare, how.puddles) }))
  ])
  // how much of the big puddles is left over the same moments, for the tablet (not followed: it only tells)
  const puddles = [{ t: atMs, v: leg.ground.deepShare }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.deepShare }))].flatMap((p) => (p.v === undefined ? [] : [{ t: p.t, v: p.v }]))
  return { target: { icao: airport.icao, kind, points }, recipe, puddles }
}

/** The calculator's words about the ground (without its advice about rain bursts), plus any snow message. */
const describe = (recipe: Recipe): string => {
  const leg = recipe.legs[0]
  return leg ? [leg.words.replace(leg.need.words, '').trim(), leg.snow?.words].filter(Boolean).join(' ') : recipe.words
}

interface Looked {
  icao: string
  at: number
  target: Target | null
  /** How fast that airport's weather is drying the ground now, mm of water an hour. */
  dryingMmH: number | undefined
  busy: boolean
  /** The weather clock the look-up was made with (see weatherClockKey): when it changes the points are no longer right. */
  weather: string
  /** The drying speed and big-puddle look the look-up was made with: when the pilot changes either, the points are no longer right. */
  options: string
  /** The share of the big puddles' depth left at that airport over the same moments as the target's points (empty: none). */
  puddles: Target['points']
}

/** Stopping because the sim was not there, or closed, is not a fault of the mod: it makes no bug file. */
class GaveUp extends Error {}
const SIM_NOT_THERE = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOENT']

/** Tries again until it works, the sim closes, or (outside service mode) half a minute passes. */
async function patiently<T>(what: () => Promise<T>, waiting: string, stopped: () => boolean): Promise<T> {
  const until = Date.now() + (service ? 20 * 60_000 : 30_000)
  let said = false
  for (;;) {
    try {
      return await what()
    } catch (e) {
      const { message, code } = e as NodeJS.ErrnoException
      const why = message || code || 'no answer'
      if (stopped() || Date.now() > until) {
        if (stopped() || SIM_NOT_THERE.includes(code ?? '')) throw new GaveUp(`${waiting}: gave up (${why})`)
        throw e
      }
      if (!said) say(`${waiting} (${why})`)
      said = true
      await sleep(5000)
    }
  }
}

async function main(): Promise<void> {
  const closeStatus = await serveStatus(status, STATUS_PORT, { choose: keeper.choose, simbrief: keeper.setSimbrief })
  if (!closeStatus) {
    say('Evaporate is already running, so this copy stops.')
    return
  }
  let stop = false
  let why = ''
  const end = (reason: string): void => {
    stop = true
    why ||= reason
  }
  process.on('SIGINT', () => end('you stopped me'))
  process.on('SIGTERM', () => end('stopped'))

  let sim: SimLink | null = null
  let engine: Engine | null = null
  let flight: FlightLog | null = null
  try {
    status.state = 'waiting for the sim'
    sim = await patiently(connectSim, 'Waiting for the sim', () => stop)
    void sim.closed.then(end)
    engine = await patiently(startEngine, 'Waiting to reach the sim\'s settings', () => stop)
    status.state = 'waiting for a flight'
    for (let tries = 0; (await engine.ground()) === null; tries++) {
      if (tries === 0) say('Waiting for a flight to load (the sim\'s ground record is not there yet). If this stays after your flight has loaded, this sim version is not supported, and nothing is changed.')
      if (stop || (!service && tries >= 2)) {
        say('I cannot find the sim\'s ground record (a different sim version?), so I have changed nothing.')
        return
      }
      await sleep(10_000)
    }
    status.state = 'running'
    say('Connected to the sim. It gets its own rain settings back when I stop.')
    flight = new FlightLog(path.join(root, 'logs', 'flights'))
    flight.event('connected')
    await run(sim, engine, flight, () => stop)
  } finally {
    status.state = 'stopped'
    await engine?.close()
    sim?.close()
    if (flight) {
      flight.event(`stopped (${why || 'time is up'})`)
      await flight.save(settings.uploadUrl || null)
    }
    // nothing in the sim is written before the flight log starts
    say(`Stopped (${why || 'time is up'}). ${flight ? 'The sim has its own rain settings again; the ground now dries at the sim\'s own speed.' : 'I changed nothing in the sim.'}`)
    closeStatus()
    try {
      if (flight) await sendFlightLog(flight)
    } catch (e) {
      say(`Flight log not saved to the reports folder: ${(e as Error).message}`)
    }
  }
}

async function run(sim: SimLink, engine: Engine, flight: FlightLog, stopped: () => boolean): Promise<void> {
  const index = defaultAirportIndex()
  const looked = new Map<'here' | 'arrival', Looked>()
  const told = new Set<string>()
  /**
   * Looks an airport up in the background: once, then every 10 minutes (a failed look-up waits as long), and again at
   * once when the time in the sim jumps. The ground is worked out for `when`, the time in the sim (see groundMoment),
   * from the weather that has actually happened there.
   */
  const lookUp = (slot: 'here' | 'arrival', airport: AirportRef, surface: Surface, when: number, weatherClock: DryingClock | null): Looked => {
    const l = looked.get(slot)
    const weather = weatherClockKey(weatherClock)
    // what the pilot chose for the drying speed and the look of the big puddles: a change makes the points wrong at once
    const how = { speed: choices.speed, puddles: choices.puddles }
    const options = `${how.speed}|${how.puddles}`
    // a changed weather clock (the sim's time was set to another hour) makes the points wrong, but not more than one look-up in 20 seconds
    const clockChanged = l !== undefined && l.weather !== weather && Date.now() - l.at >= 20_000
    const optionsChanged = l !== undefined && l.options !== options
    if (l && l.icao === airport.icao && (l.busy || (!clockChanged && !optionsChanged && !lookupStale(Date.now() - l.at, l.target?.points ?? null, when)))) return l
    const atMs = when
    // what is already known about this airport, from this role or the other, serves until the new look-up is in
    const same = l?.icao === airport.icao ? l : [...looked.values()].find((x) => x.icao === airport.icao && x.target !== null)
    const target = carriedTarget(same ? [same] : [], airport.icao, slot)
    const entry: Looked = { icao: airport.icao, at: Date.now(), target, dryingMmH: same?.dryingMmH, busy: true, weather, options, puddles: same?.puddles ?? [] }
    looked.set(slot, entry)
    say(`Looking up the weather of the last days at ${airport.icao} ...`)
    targetFor(airport, atMs, slot, surface, weatherClock, how)
      .then(({ target, recipe, puddles }) => {
        entry.target = target
        entry.puddles = puddles
        entry.dryingMmH = recipe.legs[0]?.ground.dryingMmPerHour
        say(describe(recipe))
        // one plain line when a weather service did not answer and something else covered for it
        const outage = recipe.messages.some((m) => /could not (be )?reach|used the|backup/i.test(m))
        if (outage && !told.has(airport.icao)) say(`${airport.icao}: a weather service did not answer, so I used the backup sources.`)
        if (outage) told.add(airport.icao)
        else told.delete(airport.icao)
      })
      .catch((e: Error) => {
        say(`Could not look up ${airport.icao}: ${e.message}`)
        flight.event(`look-up failed for ${airport.icao}`)
      })
      .finally(() => {
        entry.busy = false
      })
    return entry
  }

  let applied: Settings = SIM_DEFAULTS
  let plan: Plan | null = null
  let planAsked = 0
  let planWords = ''
  let eta: number | null = null
  let wasOnGround: boolean | null = null
  let setFor: string | null = null
  /** The ground as it was left on the last pass, to notice when the sim wipes it. */
  let given: number | null = null
  let lastSimMs: number | null = null
  let lastReason = ''
  /** Where the drying clock starts (see dryingMoment), and whether the sim's clock has been said to be apart from the real one. */
  let clock: DryingClock | null = null
  let clockApart = false
  let lastSaid = 0
  let lastSample = 0
  // what the sim's own rain has left on the ground, and where
  let rain: RainMemory = NO_RAIN
  const started = Date.now()
  /** What the pilot had chosen on the last pass, to put a change in the flight log. */
  let lastChoices = JSON.stringify(choices)
  /** Whether the ground follows the weather (auto), is held at a look, or Evaporate is paused. */
  let lastControl: 'auto' | 'held' | 'paused' = 'auto'

  while (!stopped() && engine.alive && (Date.now() - started) / 1000 < runSeconds) {
    await sleep(1000)
    const r: Reading | null = sim.latest()
    if (!r) continue
    const dt = lastSimMs === null ? 0 : Math.min(30, Math.max(0, (r.simMs - lastSimMs) / 1000))
    lastSimMs = r.simMs
    const current = await engine.ground()
    if (current === null) {
      status.state = 'waiting for a flight'
      continue
    }
    status.state = choices.power === 'off' ? 'paused' : 'running'
    const surface = r.surfaceType === 0 ? CONCRETE : ASPHALT
    const parked = r.onGround && r.groundKt < 1
    // the sim wipes the ground it was given while a flight loads: it is then set again at once, as at load
    if (wasWiped(parked, given, current)) {
      setFor = null
      flight.event(`the sim wiped the ground (${given!.toFixed(1)} to ${current.toFixed(1)}): setting it again at once`)
    }

    // a new flight somewhere else drops the old plan
    if (plan && parked && distanceKm(r, plan.origin) > 20 && distanceKm(r, plan.destination) > 20) {
      plan = null
      eta = null
    }
    // a name entered (or removed) in the tablet: the plan found for the old one is not this pilot's, and the new one is looked up at once
    if (keeper.simbriefChanged()) {
      plan = null
      eta = null
      planWords = ''
      planAsked = 0
    }
    // on the ground, look every two minutes: for a first plan, or a newer one made at the gate
    const who = keeper.simbrief()
    if (who && r.onGround && Date.now() - planAsked > 2 * 60_000) {
      planAsked = Date.now()
      try {
        const p = parseSimbrief(await fetchText(simbriefUrl(who)))
        if (!plan || p.generatedMs !== plan.generatedMs) {
          const check = checkPlan(p, { position: r, nowMs: Date.now() })
          // the same reason is not repeated every two minutes
          if (check.reasons.join(' ') !== planWords) for (const line of check.reasons) say(line)
          planWords = check.reasons.join(' ')
          if (check.use) {
            plan = p
            eta = r.simMs + p.blockSeconds * 1000
            say(`Using your SimBrief plan: ${p.origin.icao} to ${p.destination.icao}.`)
            flight.event(`plan ${p.origin.icao} to ${p.destination.icao}`)
          }
        }
      } catch (e) {
        const words = `Could not use the SimBrief plan: ${planProblem((e as Error).message)}`
        if (words !== planWords) say(words)
        planWords = words
      }
    }
    if (wasOnGround === true && !r.onGround) {
      // the arrival time follows the real take-off
      if (plan) eta = r.simMs + (plan.times.enrouteSeconds ?? plan.blockSeconds) * 1000
      flight.event(`took off with the ground at ${current.toFixed(1)}`)
    }
    if (wasOnGround === false && r.onGround) {
      flight.event(`landed at ${index.nearest(r, 8)?.airport.icao ?? 'an unknown place'} with the ground at ${current.toFixed(1)}, sim wet reading ${r.condition}`)
      await flight.save(settings.uploadUrl || null)
    }
    wasOnGround = r.onGround

    // which airport's weather decides now: the one you are on; in the air, the departure or destination when low and
    // close, or any airport on a low final approach (a diversion). Otherwise the destination, over the whole flight.
    const close = r.onGround ? index.nearest(r, 8) : r.aglFt < 4000 ? index.nearest(r, 15) : null
    const mine = close && plan && (close.airport.icao === plan.origin.icao || close.airport.icao === plan.destination.icao)
    const near = r.onGround || !plan || mine || (r.aglFt < 2000 && close !== null && close.km < 10) ? close : null
    // the drying clock: the ground is set from the real weather of the real time (the time in the sim does not matter
    // for that), then it dries by the clock the pilot chose: the time passing in the sim (the default) or the real time
    const spot = near?.airport.icao ?? null
    clock = followClock(clock, spot, spot !== null && setFor === spot, r.simMs, Date.now())
    // a change the pilot made in the tablet goes in the flight log
    const nowChoices = JSON.stringify(choices)
    if (nowChoices !== lastChoices) {
      lastChoices = nowChoices
      flight.event(`choices now ${nowChoices}`)
    }
    // paused, held at a look, or following the weather; coming back to the weather sets the ground again at once
    const control = choices.power === 'off' ? 'paused' : choices.look !== 'auto' ? 'held' : 'auto'
    if (control !== lastControl) {
      lastControl = control
      if (control === 'auto') {
        setFor = null
        clock = null
        rain = NO_RAIN
      }
    }
    const when = dryingMoment(choices.drying, clock, r.simMs, Date.now())
    const offMs = r.simMs - Date.now()
    const apart = Math.abs(offMs) > 10 * 60_000
    // the menu gives nonsense readings: nothing is said about them
    if (r.aglFt > -1000 && r.aglFt < 100_000 && apart !== clockApart) {
      clockApart = apart
      if (apart) say(`The time in your sim is ${gapWords(offMs)} ${offMs < 0 ? 'behind' : 'ahead of'} the real time. The ground is set for the real time, and then ${choices.drying === 'sim' ? 'dries as time passes in your sim, by the weather of the time of day your sim shows' : 'dries by the real time and weather'}.`)
    }
    let target: Target | null = null
    if (control === 'auto') {
      if (near) target = lookUp('here', near.airport, surface, when, choices.drying === 'sim' ? clock : null).target
      else if (plan) target = lookUp('arrival', plan.destination, ASPHALT, Date.now(), null).target
    }
    if (target?.kind === 'arrival' && plan) target = { ...target, toGoKm: distanceKm(r, plan.destination), fromStartKm: distanceKm(r, plan.origin) }
    // testing only: pretend the airport here should have this value
    if (showValue !== undefined && near) target = { icao: near.airport.icao, kind: 'here', points: [{ t: Date.now(), v: showValue }] }

    // the sim's rain, kept for the airport it fell on and dried by that airport's weather (not kept while paused or held:
    // the sim's own ground, or the held look, rules then)
    const place = rainPlace(near?.airport.icao ?? null, target)
    const dryingMmH = [...looked.values()].find((l) => l.icao === (place ?? rain.place))?.dryingMmH
    rain = control === 'auto' ? rememberRain(rain, r, { place, current, dt, dryingMmH, look: choices.puddles }) : NO_RAIN
    const raining = isRain(r)

    const first = control === 'auto' && firstSet(parked, target, setFor, r)
    // a destination's ground is as it really is now; the ground here is as the drying clock says (the sim's own clock
    // also paces the changes, so a pause pauses them)
    let d: Decision
    if (control === 'paused') d = decidePaused()
    else if (control === 'held') d = decideHeld(choices.look as HeldLook, current)
    else d = decide({ ...r, simMs: target?.kind === 'arrival' ? Date.now() : when }, current, target, { dt, first, simGround: waterValue(rain.water, choices.puddles) })
    if (d.settings.wet !== applied.wet || d.settings.dry !== applied.dry) {
      await engine.set(d.settings)
      applied = d.settings
    }
    if (d.ground !== null) await engine.setGround(d.ground)
    if (first && target && !isRain(r)) {
      setFor = target.icao
      flight.event(`set the ground at ${target.icao} to ${(d.ground ?? current).toFixed(1)}`)
    }

    const ground = d.ground ?? current
    // while paused nothing is given, so the sim's own changes are not taken for a wipe
    given = control === 'paused' ? null : ground
    const where = near ? near.airport.icao : null
    // what is left of the big puddles here, as the weather of this airport says (only for the tablet to show)
    const here = near ? looked.get('here') : undefined
    const left = here && here.icao === near?.airport.icao && here.puddles.length > 0 ? targetAt(here.puddles, when) : 0
    Object.assign(status, {
      airport: where,
      ground,
      want: d.want,
      reason: d.reason,
      // nothing to tell when the pilot chose to ignore the big puddles
      puddles: choices.puddles !== 'off' && left >= BIG_PUDDLE_MIN ? Math.round(left * 100) / 100 : null,
      drying: choices.drying,
      options: { ...choices },
      departure: plan?.origin.icao ?? null,
      destination: plan?.destination.icao ?? null,
      eta: eta === null ? null : new Date(eta).toISOString(),
      toGoKm: plan ? distanceKm(r, plan.destination) : null,
      totalKm: plan ? distanceKm(plan.origin, plan.destination) : null,
      rain: raining ? r.rateMmH : 0,
      simWet: r.condition,
      updated: new Date().toISOString()
    })
    if (d.reason !== lastReason || Date.now() - lastSaid > 5 * 60_000) {
      lastReason = d.reason
      lastSaid = Date.now()
      say(`${where ?? 'In flight'}: ground ${ground.toFixed(1)} of 10${d.want === null ? '' : `, should be ${d.want.toFixed(1)}`}. ${d.reason}`)
    }
    if (Date.now() - lastSample >= 10_000) {
      lastSample = Date.now()
      flight.sample({ simTime: new Date(r.simMs).toISOString(), airport: where, onGround: r.onGround, aglFt: Math.round(r.aglFt), ground, want: d.want, reason: d.reason, simWet: r.condition, rainMmH: r.rateMmH })
    }
  }
}

async function failed(e: Error): Promise<void> {
  say(`Evaporate could not run: ${e.message}`)
  process.exitCode = 1
  if (!(e instanceof GaveUp)) await sendBug(`Evaporate could not run: ${e.message}\n\n${e.stack ?? ''}`).catch(() => {})
}
// a crash anywhere still leaves a bug file, then stops as it would have
process.on('uncaughtException', (e) => void failed(e).finally(() => process.exit(1)))
main().catch(failed)
