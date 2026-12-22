/**
 * Evaporate, running: it reads the sim, works out from real weather what the ground should be at the airport you are
 * on, near or flying to, and sets the sim's ground to that directly: no rain, no Developer Mode. Real rain in the sim
 * is left to the sim and then held and dried by the weather. When it stops, the sim gets its own settings back.
 *
 *   node src/control/run.ts [--simbrief NAME] [--service] [--ground real|sim] [--clock sim|real] [--seconds N] [--show VALUE (testing: this airport's ground)]
 *
 * --service is how the sim starts it: it waits for the sim and the flight instead of giving up. start-evaporate.bat adds --by-hand.
 * The ground is set for the date and time the sim shows ("groundFor": "sim", the default, the tablet's "Ground for: Sim
 * date"), from the real weather recorded then, and follows the sim's clock from there ("dryingClock" is then not used).
 * With "groundFor": "real" it is set from the real weather of the real time (whatever time the sim shows). After that it dries
 * by the time passing in the sim ("dryingClock": "sim", the default) or by the real time ("dryingClock": "real").
 * settings.json (kept on this PC): { "simbrief": "NAME or Pilot ID", "groundFor": "sim", "dryingClock": "sim",
 * "dryingSpeed": "normal", "puddleLook": "damp", "uploadUrl": "", "reportsRepo": "" }. The tablet app changes simbrief,
 * groundFor, dryingClock, dryingSpeed and puddleLook while this runs (see keeper.ts) and the file keeps them for the next start.
 * reportsRepo: a folder linked to your own GitHub repository; each flight's log, and a bug file if the mod fails, go
 * there with personal details taken out (see reports.ts).
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { diskCache } from '../cache.ts'
import { defaultAirportIndex, recipeFor, weatherClockKey } from '../flight.ts'
import { distanceKm } from '../geo.ts'
import { createLog } from '../log.ts'
import { createFetchText } from '../net.ts'
import type { Recipe } from '../recipe.ts'
import { GITHUB_BUG_FORM_URL, gatherBug, saveLocalBug, scrubber, share } from '../reports.ts'
import { checkPlan, parseSimbrief, planProblem, simbriefUrl, type Plan } from '../simbrief.ts'
import { buildRwycc } from '../rwycc.ts'
import { SNOW_CONFIG, airportAirC, applySnowPatches, buildSnowStatus, isSimSnow, livePavementC } from '../snow.ts'
import type { AirportRef } from '../types.ts'
import { ASPHALT, BIG_PUDDLE_MIN, CONCRETE, MOD_MODEL, type Surface } from '../wetness.ts'
import { choicesFromSettings, speedParams, type Choices, type DryingSpeed, type GroundFor, type HeldLook, type PuddleLook, type SnowPatches } from './choices.ts'
import { carriedTarget, clockWords, decide, decideHeld, decidePaused, firstSet, followable, followClock, groundMoment, groundValue, isRain, lookupStale, NO_RAIN, rainPlace, rememberRain, SIM_DATE_MAX_OFFSET_HOURS, SIM_DEFAULTS, targetAt, wasWiped, waterValue, type Decision, type DryingClock, type RainMemory, type Reading, type Settings, type Target } from './controller.ts'
import { startEngine, type Engine } from './engine.ts'
import { ensureHelper, helperExe, helperProblem } from './helper.ts'
import { FlightLog } from './flightlog.ts'
import { createKeeper } from './keeper.ts'
import { buildWords, foundWords, searchingWords, simStatus, strangeLooks, UNSUPPORTED_AFTER, unsupportedWords, writeSimBuild } from './simbuild.ts'
import { communityFolder } from './simfolder.ts'
import { keepSprayFix, simIsRunning, simTemplates, SPRAY_PACKAGE, sprayFixNeeded } from './sprayfix.ts'
import { connectSim, type SimLink } from './simlink.ts'
import { checkFor, startupChecks, startupEntries, startupStatus } from './startup.ts'
import { newStatus, serveStatus, STATUS_PORT } from './status.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const logFile = path.join(root, 'logs', 'evaporate-run.log')

const args = process.argv.slice(2)
const value = (name: string): string | undefined => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
let settings: { simbrief?: string; uploadUrl?: string; reportsRepo?: string; dryingClock?: string; sprayFix?: boolean } = {}
try {
  settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^﻿/, ''))
} catch {
  // no settings file: only what is typed
}
const service = args.includes('--service')
const runSeconds = Number(value('--seconds') ?? Infinity)
const showValue = value('--show') === undefined ? undefined : Number(value('--show'))
/**
 * What the pilot has chosen (see choices.ts): what the ground is set for (the sim's date unless chosen otherwise), the clock
 * it dries by (sim time unless chosen otherwise), how big puddles look, how fast it dries, on or off, and a held look. The
 * first four come from settings.json (or --ground and --clock) and are kept there; the tablet changes them while the mod runs.
 */
const choices: Choices = choicesFromSettings(settings)
if (value('--ground') !== undefined) choices.groundFor = value('--ground') === 'sim' ? 'sim' : 'real'
if (value('--clock') !== undefined) choices.drying = value('--clock') === 'real' ? 'real' : 'sim'

const status = newStatus()
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string }
  if (typeof pkg.version === 'string' && pkg.version) status.version = pkg.version
} catch {
  // keep default version from newStatus()
}
status.options = { ...choices }
status.drying = choices.drying
const bugContext: { airport: string | null; atMs: number | undefined; surface: 'asphalt' | 'concrete' } = {
  airport: null,
  atMs: undefined,
  surface: 'asphalt'
}
fs.mkdirSync(path.dirname(logFile), { recursive: true })
function say(text: string): void {
  const line = `${new Date().toTimeString().slice(0, 8)}  ${text}`
  console.log(line)
  fs.appendFileSync(logFile, `${line}\n`)
  status.log = [...status.log, line].slice(-8)
}
/** A line for the log file only, not the tablet's list: something that helps work out a problem later. */
function note(text: string): void {
  const line = `${new Date().toTimeString().slice(0, 8)}  ${text}`
  console.log(line)
  fs.appendFileSync(logFile, `${line}\n`)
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

const community = communityFolder()

/**
 * What the helper says about the sim's program: the tablet gets the version and the store (never the program's place, which
 * can hold the Windows user name: that page is open to every program on this PC), the log gets one plain line, and
 * logs/sim-build.json keeps all of it for a bug file.
 */
let simSeen = ''
let foundSaid = false
function noteSim(engine: Engine): void {
  const info = engine.sim
  if (!info) return
  status.sim = simStatus(info)
  const key = JSON.stringify(info)
  if (key === simSeen) return
  if (simSeen === '') say(`The sim is ${buildWords(info.build)}.`)
  simSeen = key
  // a copy of the sim the mod was not made for: said once when its ground has been found by searching, and whenever the search says something new
  if (info.found && !foundSaid) {
    foundSaid = true
    say(foundWords(info))
  } else if (info.supported === null && info.note) say(searchingWords(info))
  try {
    writeSimBuild(path.join(root, 'logs', 'sim-build.json'), info)
  } catch {
    // the note is only for a bug file: the mod does not stop for it
  }
}

/**
 * The engine spray fix (see sprayfix.ts), from the effect file of the sim that is running. A missing package is made at once
 * (it shows from the next sim start); one that is there is only changed once the sim has closed (finishSpray).
 */
let sprayProgram: string | null = null
const existing = (file: string): string | null => (fs.existsSync(file) ? file : null)
function planSpray(engine: Engine): void {
  const program = engine.sim?.build.path
  if (!program || sprayProgram !== null) return
  sprayProgram = program
  try {
    if (settings.sprayFix !== false && !fs.existsSync(path.join(community, SPRAY_PACKAGE))) {
      note(keepSprayFix(community, existing(simTemplates(path.dirname(program))), true, status.version).words)
    }
  } catch (e) {
    note(`Engine spray fix not made: ${(e as Error).message}`)
  }
}
async function finishSpray(): Promise<void> {
  if (!sprayProgram) return
  try {
    const file = existing(simTemplates(path.dirname(sprayProgram)))
    const on = settings.sprayFix !== false
    if (!sprayFixNeeded(community, file, on)) return
    // the sim takes a few seconds to close after it says so
    for (let i = 0; i < 30 && simIsRunning(); i++) await sleep(2000)
    if (simIsRunning()) {
      note('Engine spray fix: the sim is still running, so it is brought up to date another time.')
      return
    }
    note(keepSprayFix(community, file, on, status.version).words)
  } catch (e) {
    note(`Engine spray fix not brought up to date: ${(e as Error).message}`)
  }
}

/**
 * Whether the sim will start Evaporate by itself next time (see startup.ts). Looked at when the mod starts, every minute and
 * when it stops, so the log shows when another program took Evaporate off the list. It is said once for every change.
 */
let startupSeen = ''
function noteStartup(): void {
  try {
    const check = checkFor(startupChecks(root), status.sim?.edition ?? null)
    const now = startupStatus(check)
    const wasFine = check !== null && startupSeen === `${check.copy}|fine|`
    // the sim has just started Evaporate from this very list, so it could read it: only a list that breaks later counts
    if (check?.state === 'damaged list' && service && !args.includes('--by-hand') && startupSeen === '') return
    status.startup = now
    const key = check === null ? '' : `${check.copy}|${check.state}|${check.folder ?? ''}`
    if (key === startupSeen || check === null || now === null) return
    startupSeen = key
    if (now.ok) note(`On the startup list of ${check.copy}.`)
    else {
      if (wasFine) note('The sim\'s startup list was changed while Evaporate was running.')
      if (check.folder) note(`The startup list names this folder: ${check.folder}`)
      say(now.words)
    }
  } catch (e) {
    // only a help for the player: it must never stop the mod
    if (startupSeen !== 'failed') note(`Could not look at the sim's startup list: ${(e as Error).message}`)
    startupSeen = 'failed'
  }
}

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
  const file = gatherBug(root, community, what, new Date(), {
    options: choices,
    airport: bugContext.airport,
    atMs: bugContext.atMs,
    surface: bugContext.surface,
    startup: startupEntries(startupChecks(root))
  })
  const done = await share(settings.reportsRepo, [file], `Bug: ${what.split('\n')[0]!.slice(0, 60)}`, clean)
  say(`Bug file ${path.basename(file.to)}: ${done.words}`)
}

const fetchText = createFetchText({ say })
const deps = { fetchText, log: createLog({ write: () => {} }), cache: diskCache(path.join(root, 'logs', 'weather-cache')) }

/**
 * The mod's ground model (MOD_MODEL): the pavement keeps its heat, puddles need about 1.5 mm of rain (full at about 4 mm),
 * heavy rain leaves big puddles in the low spots, and the puddles drain away whatever the weather (since 1.2.1). The drying
 * and the drainage run at the speed the pilot chose (half, normal, double).
 */
const modelFor = (surface: Surface, speed: DryingSpeed, realSnow: Choices['realSnow']) => ({
  ...MOD_MODEL,
  surface,
  ...speedParams(speed, MOD_MODEL.deepMaxMmH),
  realSnow: realSnow === 'on'
})

/**
 * The ground at an airport from its own weather, as values the controller can follow. With a `weatherClock` the values after
 * the moment the ground was set follow the weather of the sim's time of day (see weatherByClock), on the same timeline.
 * `mode` "sim": `atMs` is the sim's own date and time, which may be years ago: the weather then comes from the archives.
 */
async function targetFor(
  airport: AirportRef,
  atMs: number,
  kind: Target['kind'],
  surface: Surface,
  weatherClock: DryingClock | null,
  how: { speed: DryingSpeed; puddles: PuddleLook; realSnow: Choices['realSnow']; snowPatches: SnowPatches },
  mode: GroundFor
): Promise<{
  target: Target | null
  recipe: Recipe
  puddles: Target['points']
  filmMm: Target['points']
  puddleMm: Target['points']
  rainMmH: Target['points']
  depthCm: number | null
  snowDataMissing: boolean
  snowMm: Target['points']
  iceMm: Target['points']
  meltMmH: Target['points']
}> {
  const recipe = await recipeFor(airport.icao, atMs, deps, {
    airport,
    role: kind === 'arrival' ? 'destination' : 'departure',
    ground: modelFor(surface, how.speed, how.realSnow),
    weatherClock,
    ...(mode === 'sim' ? { maxClockOffsetHours: SIM_DATE_MAX_OFFSET_HOURS } : {})
  })
  const leg = recipe.legs[0]
  if (recipe.status !== 'ok' || !leg) {
    return { target: null, recipe, puddles: [], filmMm: [], puddleMm: [], rainMmH: [], depthCm: null, snowDataMissing: false, snowMm: [], iceMm: [], meltMmH: [] }
  }
  const realSnowOn = how.realSnow === 'on'
  const depthCm = leg.snow?.depthCm ?? null
  const snowDataMissing = depthCm === null
  const depthSnow = (depthCm ?? 0) >= SNOW_CONFIG.lyingMinCm
  const snowNow = realSnowOn && ((leg.ground.snowMm ?? 0) > 0 || depthSnow)
  const valOf = (wetShare: number, puddleShare: number, filmMm: number, deepShare: number | undefined, snowMm: number | undefined, fallbackSnow: boolean): number => {
    const raw = groundValue(wetShare, puddleShare, filmMm, deepShare, how.puddles)
    if (!realSnowOn) return raw
    const lying = (snowMm ?? 0) > 0 || fallbackSnow
    return applySnowPatches(raw, lying, how.snowPatches)
  }
  // `how` is what the pilot chose for the drying speed (in the model above), big puddles and Real Snow wet patches (in the values)
  const points = followable([
    { t: atMs, v: valOf(leg.ground.wetShare, leg.ground.puddleShare, leg.ground.filmMm, leg.ground.deepShare, leg.ground.snowMm, depthSnow) },
    ...leg.later.map((l) => ({ t: Date.parse(l.at), v: valOf(l.wetShare, l.puddleShare, l.filmMm, l.deepShare, l.snowMm, false) }))
  ])
  // how much of the big puddles is left over the same moments, for the tablet (not followed: it only tells)
  const puddles = [{ t: atMs, v: leg.ground.deepShare }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.deepShare }))].flatMap((p) => (p.v === undefined ? [] : [{ t: p.t, v: p.v }]))
  const filmMm = [{ t: atMs, v: leg.ground.filmMm }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.filmMm }))]
  const puddleMm = [{ t: atMs, v: leg.ground.puddleMm }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.puddleMm ?? 0 }))]
  const rainMmH = [{ t: atMs, v: leg.ground.rainMmH ?? 0 }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.rainMmH ?? 0 }))]
  // pavement and weather air temperature over the same moments, so the once-a-second loop has the live pavement temperature
  const pavement = [{ t: atMs, v: leg.ground.pavementC }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.pavementC }))].flatMap((p) => (typeof p.v === 'number' ? [{ t: p.t, v: p.v }] : []))
  const air = [{ t: atMs, v: leg.ground.airC }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.airC }))].flatMap((p) => (typeof p.v === 'number' ? [{ t: p.t, v: p.v }] : []))
  const snowMm = [{ t: atMs, v: leg.ground.snowMm }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.snowMm }))].flatMap((p) => (typeof p.v === 'number' ? [{ t: p.t, v: p.v }] : []))
  const iceMm = [{ t: atMs, v: leg.ground.iceMm }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.iceMm }))].flatMap((p) => (typeof p.v === 'number' ? [{ t: p.t, v: p.v }] : []))
  const meltMmH = [{ t: atMs, v: leg.ground.meltMmH }, ...leg.later.map((l) => ({ t: Date.parse(l.at), v: l.meltMmH }))].flatMap((p) => (typeof p.v === 'number' ? [{ t: p.t, v: p.v }] : []))
  return {
    target: {
      icao: airport.icao,
      kind,
      points,
      ...(pavement.length > 0 ? { pavement } : {}),
      ...(air.length > 0 ? { air } : {}),
      snowLying: snowNow
    },
    recipe,
    puddles,
    filmMm,
    puddleMm,
    rainMmH,
    depthCm,
    snowDataMissing,
    snowMm,
    iceMm,
    meltMmH
  }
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
  /** The drying speed, big-puddle look and what the ground is set for that the look-up was made with: when the pilot changes any, the points are no longer right. */
  options: string
  /** What the look-up was made for: the real time, or the sim's own date and time. */
  mode: GroundFor
  /** The share of the big puddles' depth left at that airport over the same moments as the target's points (empty: none). */
  puddles: Target['points']
  /** Physical water film (mm), standing puddle pocket depth (mm), and model rain rate (mm/h) over time (for RWYCC). */
  filmMm: Target['points']
  puddleMm: Target['points']
  rainMmH: Target['points']
  /** Snow depth at that airport, cm (null when the weather model gave none). */
  depthCm: number | null
  /** True when the look-up finished cleanly without snow depth data. */
  snowDataMissing: boolean
  /** Snow store (mm), ice store (mm) and melt rate (mm/h) over the same moments as the target's points. */
  snowMm: Target['points']
  iceMm: Target['points']
  meltMmH: Target['points']
}

/** What the tablet says under "Waiting" while no flight is loaded. */
const WAITING_FOR_FLIGHT = 'Waiting for a flight to load.'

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
  const closeStatus = await serveStatus(status, STATUS_PORT, {
    choose: keeper.choose,
    simbrief: keeper.setSimbrief,
    bugReport: () => {
      const done = saveLocalBug(root, community, 'Reported from tablet app', clean, {
        options: choices,
        airport: bugContext.airport,
        atMs: bugContext.atMs,
        surface: bugContext.surface,
        startup: startupEntries(startupChecks(root))
      })
      if (done.ok && done.file) say(`Saved bug file ${done.file}.`)
      return done
    },
    openReportForm: () => {
      try {
        const child = spawn('cmd', ['/c', 'start', '', GITHUB_BUG_FORM_URL], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        say('Opened the GitHub report form in your browser.')
        return { ok: true, url: GITHUB_BUG_FORM_URL, words: 'Opened the GitHub report form in your browser.' }
      } catch (e) {
        return { ok: false, words: `Could not open the browser: ${(e as Error).message}` }
      }
    },
    // a bug file then shows whether the tablet app could reach the mod
    seen: (agent, tablet) =>
      note(
        tablet
          ? `The tablet app reached Evaporate for the first time, by: ${agent}`
          : `Something other than the tablet app (normally a web browser) asked for the status for the first time, by: ${agent || 'a program that gives no name'}`
      ),
    missed: (count) => note(count ? `The tablet app says its last ${count} questions got no answer.` : 'The tablet app gets its answers again.')
  })
  if (!closeStatus) {
    say('Evaporate is already running, so this copy stops.')
    noteStartup()
    return
  }
  noteStartup()
  const startupTimer = setInterval(noteStartup, 60_000)
  startupTimer.unref()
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
    status.reason = 'Waiting for the sim to start.'
    sim = await patiently(connectSim, 'Waiting for the sim', () => stop)
    void sim.closed.then(end)
    note('Connected to SimConnect; looking for the sim\'s ground settings...')
    status.state = 'connecting to the sim'
    status.reason = 'Connected to the sim; looking for its ground settings.'
    // the helper program: built again when an antivirus program removed it, and the tablet says in words when it is missing or
    // cannot start (GitHub issue 9), instead of only "Connecting"
    let helperChecked = false
    let helperMissing: string | null = null
    let helperTold = ''
    const startHelper = async (): Promise<Engine> => {
      if (!helperChecked) {
        helperChecked = true
        const h = ensureHelper(root)
        if (h.ok && h.rebuilt) say('Evaporate\'s helper program (groundctl.exe) was missing, so I built it again. If this happens again, an antivirus program is probably removing it: let your antivirus allow the Evaporate folder.')
        if (!h.ok) helperMissing = h.words
      }
      try {
        return await startEngine()
      } catch (e) {
        const exe = helperExe(root)
        const words = helperMissing !== null && !fs.existsSync(exe) ? helperMissing : helperProblem(exe, (e as Error).message)
        if (words) {
          status.reason = words
          if (words !== helperTold) say(words)
          helperTold = words
        }
        throw e
      }
    }
    engine = await patiently(startHelper, 'Waiting to reach the sim\'s settings', () => stop)
    noteSim(engine)
    planSpray(engine)
    noteStartup()
    status.state = 'waiting for a flight'
    status.reason = WAITING_FOR_FLIGHT
    // how many looks in a row found the sim's program to be one the mod does not know
    let strange = 0
    for (let tries = 0; (await engine.ground()) === null; tries++) {
      noteSim(engine)
      const info = engine.sim
      strange = strangeLooks(strange, info)
      if (tries === 0) say('Waiting for a flight to load (the sim\'s ground record is not there yet). If this stays after your flight has loaded, this sim version is not supported, and nothing is changed.')
      if (info && strange >= UNSUPPORTED_AFTER) {
        // the tablet says so in words (an older tablet shows the reason line too), and the mod stays, changing nothing, until the sim
        // closes, so the page never just says "not running"
        if (status.state !== 'sim not supported') say(unsupportedWords(info))
        status.state = 'sim not supported'
        status.reason = unsupportedWords(info)
      } else if (status.state === 'sim not supported') {
        status.state = 'waiting for a flight'
        status.reason = WAITING_FOR_FLIGHT
      }
      // a copy of the sim the mod was not made for, whose ground code was found while no ground record is in memory yet: the tablet says what is going on
      if (status.state === 'waiting for a flight') status.reason = info !== null && info.supported === null && info.note ? searchingWords(info) : WAITING_FOR_FLIGHT
      if (stop || (!service && tries >= 2)) {
        if (!stop) say(info?.supported === false ? unsupportedWords(info) : 'I cannot find the sim\'s ground record (a different sim version?), so I have changed nothing.')
        return
      }
      await sleep(10_000)
    }
    noteSim(engine)
    status.state = 'running'
    say('Connected to the sim. It gets its own rain settings back when I stop.')
    flight = new FlightLog(path.join(root, 'logs', 'flights'))
    flight.event('connected')
    await run(sim, engine, flight, () => stop)
  } finally {
    status.state = 'stopped'
    clearInterval(startupTimer)
    noteStartup()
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
    await finishSpray()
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
  const lookUp = (slot: 'here' | 'arrival', airport: AirportRef, surface: Surface, when: number, weatherClock: DryingClock | null, mode: GroundFor): Looked => {
    const l = looked.get(slot)
    const weather = weatherClockKey(weatherClock)
    // what the pilot chose for the drying speed, big puddles, Real Snow and what the ground is set for: a change makes the points wrong at once
    const how = { speed: choices.speed, puddles: choices.puddles, realSnow: choices.realSnow, snowPatches: choices.snowPatches }
    const options = `${how.speed}|${how.puddles}|${how.realSnow}|${how.snowPatches}|${mode}`
    // a changed weather clock (the sim's time was set to another hour) makes the points wrong, but not more than one look-up in 20 seconds
    const clockChanged = l !== undefined && l.weather !== weather && Date.now() - l.at >= 20_000
    const optionsChanged = l !== undefined && l.options !== options
    if (l && l.icao === airport.icao && (l.busy || (!clockChanged && !optionsChanged && !lookupStale(Date.now() - l.at, l.target?.points ?? null, when)))) return l
    const atMs = when
    // what is already known about this airport, from this role or the other, serves until the new look-up is in (only what was
    // made for the same moment: the ground of the real time is not the ground of the sim's date)
    const same = l?.icao === airport.icao && l.mode === mode ? l : [...looked.values()].find((x) => x.icao === airport.icao && x.target !== null && x.mode === mode)
    const target = carriedTarget(same ? [same] : [], airport.icao, slot)
    const entry: Looked = {
      icao: airport.icao,
      at: Date.now(),
      target,
      dryingMmH: same?.dryingMmH,
      busy: true,
      weather,
      options,
      mode,
      puddles: same?.puddles ?? [],
      filmMm: same?.filmMm ?? [],
      puddleMm: same?.puddleMm ?? [],
      rainMmH: same?.rainMmH ?? [],
      depthCm: same?.depthCm ?? null,
      snowDataMissing: same?.snowDataMissing ?? false,
      snowMm: same?.snowMm ?? [],
      iceMm: same?.iceMm ?? [],
      meltMmH: same?.meltMmH ?? []
    }
    looked.set(slot, entry)
    say(mode === 'sim' ? `Looking up the weather of the days before your sim's date (${new Date(atMs).toISOString().slice(0, 16).replace('T', ' ')} UTC) at ${airport.icao} ...` : `Looking up the weather of the last days at ${airport.icao} ...`)
    targetFor(airport, atMs, slot, surface, weatherClock, how, mode)
      .then(({ target, recipe, puddles, filmMm, puddleMm, rainMmH, depthCm, snowDataMissing, snowMm, iceMm, meltMmH }) => {
        entry.target = target
        entry.puddles = puddles
        entry.filmMm = filmMm
        entry.puddleMm = puddleMm
        entry.rainMmH = rainMmH
        entry.depthCm = depthCm
        entry.snowDataMissing = snowDataMissing
        entry.snowMm = snowMm
        entry.iceMm = iceMm
        entry.meltMmH = meltMmH
        entry.dryingMmH = recipe.legs[0]?.ground.dryingMmPerHour
        say(describe(recipe))
        // one plain line when a weather service did not answer and something else covered for it (not for a sim date more than
        // three weeks back: the official service keeps only the last weeks, so the archive answering is the normal way there)
        const archiveOnly = mode === 'sim' && atMs < Date.now() - 21 * 86_400_000
        const outage = !archiveOnly && recipe.messages.some((m) => /could not (be )?reach|used the|backup/i.test(m))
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
  /** Where the drying clock starts (see dryingMoment), and what has last been said about the sim's clock being apart from the real one (see clockWords). */
  let clock: DryingClock | null = null
  let lastClockKey = 'false|real|false'
  /** What the ground was set for on the last pass, the real time or the sim's date: a change sets the ground again at once. */
  let lastMode: GroundFor | null = null
  let lastSaid = 0
  let lastSample = 0
  // what the sim's own rain has left on the ground, and where
  let rain: RainMemory = NO_RAIN
  const started = Date.now()
  /** What the pilot had chosen on the last pass, to put a change in the flight log. */
  let lastChoices = JSON.stringify(choices)
  /** Whether the ground follows the weather (auto), is held at a look, or Evaporate is paused. */
  let lastControl: 'auto' | 'held' | 'paused' = 'auto'
  /** Last Real Snow status key logged to the Latest list, so snow lines appear once per change. */
  let lastSnowNote = ''

  while (!stopped() && engine.alive && (Date.now() - started) / 1000 < runSeconds) {
    await sleep(1000)
    const r: Reading | null = sim.latest()
    if (!r) continue
    const dt = lastSimMs === null ? 0 : Math.min(30, Math.max(0, (r.simMs - lastSimMs) / 1000))
    lastSimMs = r.simMs
    const current = await engine.ground()
    if (current === null) {
      status.state = 'waiting for a flight'
      status.reason = WAITING_FOR_FLIGHT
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
    // the moment the ground is worked out for: the date and time the sim shows (the default) or the real time
    let moment = groundMoment(choices.groundFor, choices.drying, clock, r.simMs, Date.now())
    // a change of what it is set for (the pilot's switch, or a sim date with no weather to follow) sets the ground again at once
    if (moment.mode !== lastMode) {
      if (lastMode !== null) {
        setFor = null
        clock = null
        moment = groundMoment(choices.groundFor, choices.drying, clock, r.simMs, Date.now())
      }
      lastMode = moment.mode
    }
    const when = moment.ms
    const offMs = r.simMs - Date.now()
    const clockKey = `${Math.abs(offMs) > 10 * 60_000}|${moment.mode}|${moment.fellBack}`
    // the menu gives nonsense readings: nothing is said about them
    if (r.aglFt > -1000 && r.aglFt < 100_000 && clockKey !== lastClockKey) {
      lastClockKey = clockKey
      const words = clockWords(offMs, moment, choices.drying)
      if (words) say(words)
    }
    let target: Target | null = null
    // a destination's ground is worked out for now: the real time, or (with the sim's date) the sim's clock
    const arrivalMs = moment.mode === 'sim' ? r.simMs : Date.now()
    if (control === 'auto') {
      if (near) target = lookUp('here', near.airport, surface, when, moment.mode === 'real' && choices.drying === 'sim' ? clock : null, moment.mode).target
      else if (plan) target = lookUp('arrival', plan.destination, ASPHALT, arrivalMs, null, moment.mode).target
    }
    if (target?.kind === 'arrival' && plan) target = { ...target, toGoKm: distanceKm(r, plan.destination), fromStartKm: distanceKm(r, plan.origin) }
    // testing only: pretend the airport here should have this value
    if (showValue !== undefined && near) target = { icao: near.airport.icao, kind: 'here', points: [{ t: Date.now(), v: showValue }] }

    // the sim's rain, kept for the airport it fell on and dried by that airport's weather (not kept while paused or held:
    // the sim's own ground, or the held look, rules then)
    const targetTime = target?.kind === 'arrival' ? arrivalMs : when
    const realSnowOn = choices.realSnow === 'on'
    const modelPav = target?.pavement && target.pavement.length > 0 ? targetAt(target.pavement, targetTime) : null
    const modelAir = target?.air && target.air.length > 0 ? targetAt(target.air, targetTime) : null
    const pavementC = livePavementC(modelPav, modelAir, r.tempC, SNOW_CONFIG, r)
    const place = rainPlace(near?.airport.icao ?? null, target)
    const dryingMmH = [...looked.values()].find((l) => l.icao === (place ?? rain.place))?.dryingMmH
    rain =
      control === 'auto'
        ? rememberRain(rain, r, {
            place,
            current,
            dt,
            dryingMmH,
            look: choices.puddles,
            scale: speedParams(choices.speed).dryingScale,
            realSnow: realSnowOn,
            pavementC
          })
        : NO_RAIN
    const raining = isRain(r)

    const first = control === 'auto' && firstSet(parked, target, setFor, r)
    // a destination's ground is as it really is now; the ground here is as the drying clock says (the sim's own clock
    // also paces the changes, so a pause pauses them)
    let d: Decision
    if (control === 'paused') d = decidePaused()
    else if (control === 'held') d = decideHeld(choices.look as HeldLook, current)
    else {
      d = decide({ ...r, simMs: targetTime }, current, target, {
        dt,
        first,
        simGround: waterValue(rain.water, choices.puddles),
        realSnow: realSnowOn,
        snowLying: target?.snowLying ?? false,
        pavementC
      })
    }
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
    bugContext.airport = where ?? plan?.destination.icao ?? bugContext.airport
    bugContext.atMs = targetTime
    bugContext.surface = surface === CONCRETE ? 'concrete' : 'asphalt'
    // what is left of the big puddles here, as the weather of this airport says (only for the tablet to show)
    const here = near ? looked.get('here') : undefined
    const hereMatch = here && here.icao === near?.airport.icao ? here : undefined
    const left = hereMatch && hereMatch.puddles.length > 0 ? targetAt(hereMatch.puddles, when) : 0
    const statusPuddles = choices.puddles !== 'off' && left >= BIG_PUDDLE_MIN ? Math.round(left * 100) / 100 : null
    const snowing = isSimSnow(r)
    const simWantedWet = snowing && d.want !== null && current > d.want + 0.02
    const hereSnowMm = hereMatch && hereMatch.snowMm.length > 0 ? targetAt(hereMatch.snowMm, when) : 0
    const hereIceMm = hereMatch && hereMatch.iceMm.length > 0 ? targetAt(hereMatch.iceMm, when) : 0
    const hereMeltMmH = hereMatch && hereMatch.meltMmH.length > 0 ? targetAt(hereMatch.meltMmH, when) : 0
    // the weather's air when the sim's is from elsewhere (high up, or still the last airport's right after a move)
    const hereAirC = airportAirC(modelAir, r.tempC, SNOW_CONFIG, r)
    const snowStatus = buildSnowStatus({
      airport: where,
      realSnow: choices.realSnow,
      paused: control === 'paused',
      manualLook: choices.look,
      ground,
      want: d.want,
      puddles: statusPuddles,
      depthCm: hereMatch?.depthCm ?? null,
      snowDataMissing: hereMatch?.snowDataMissing ?? false,
      airC: hereAirC,
      pavementC,
      meltMmH: hereMeltMmH,
      snowing,
      snowRateMmH: r.rateMmH,
      simWantedWet,
      reason: d.reason
    })
    const hereFilmMm = Math.max(hereMatch && hereMatch.filmMm.length > 0 ? targetAt(hereMatch.filmMm, when) : 0, rain.place === where ? rain.water.filmMm : 0)
    const herePuddleMm = Math.max(hereMatch && hereMatch.puddleMm.length > 0 ? targetAt(hereMatch.puddleMm, when) : 0, rain.place === where ? rain.water.puddleMm : 0)
    const arr = !where && plan ? looked.get('arrival') : undefined
    const arrMatch = arr && arr.icao === plan?.destination.icao && arr.target && arr.target.points.length > 0 ? arr : undefined
    const arrLeft = arrMatch && arrMatch.puddles.length > 0 ? targetAt(arrMatch.puddles, arrivalMs) : 0
    const rwyccStatus = where
      ? buildRwycc({
          airport: where,
          realSnow: choices.realSnow,
          paused: control === 'paused',
          manualLook: choices.look,
          ground,
          filmMm: hereFilmMm,
          puddleMm: herePuddleMm,
          puddles: statusPuddles,
          rainMmH: raining ? r.rateMmH : 0,
          snowing,
          snowRateMmH: snowing ? r.rateMmH : 0,
          depthCm: hereMatch?.depthCm ?? null,
          snowMm: hereSnowMm,
          iceMm: hereIceMm,
          meltMmH: hereMeltMmH,
          airC: hereAirC,
          pavementC
        })
      : arrMatch
        ? buildRwycc({
            airport: arrMatch.icao,
            isDestination: true,
            realSnow: choices.realSnow,
            paused: control === 'paused',
            manualLook: choices.look,
            ground: targetAt(arrMatch.target!.points, arrivalMs),
            filmMm: arrMatch.filmMm.length > 0 ? targetAt(arrMatch.filmMm, arrivalMs) : 0,
            puddleMm: arrMatch.puddleMm.length > 0 ? targetAt(arrMatch.puddleMm, arrivalMs) : 0,
            puddles: choices.puddles !== 'off' && arrLeft >= BIG_PUDDLE_MIN ? Math.round(arrLeft * 100) / 100 : null,
            rainMmH: arrMatch.rainMmH.length > 0 ? targetAt(arrMatch.rainMmH, arrivalMs) : 0,
            snowing: false,
            snowRateMmH: 0,
            depthCm: arrMatch.depthCm,
            snowMm: arrMatch.snowMm.length > 0 ? targetAt(arrMatch.snowMm, arrivalMs) : 0,
            iceMm: arrMatch.iceMm.length > 0 ? targetAt(arrMatch.iceMm, arrivalMs) : 0,
            meltMmH: arrMatch.meltMmH.length > 0 ? targetAt(arrMatch.meltMmH, arrivalMs) : 0,
            airC: arrMatch.target!.air && arrMatch.target!.air.length > 0 ? targetAt(arrMatch.target!.air, arrivalMs) : null,
            pavementC: arrMatch.target!.pavement && arrMatch.target!.pavement.length > 0 ? targetAt(arrMatch.target!.pavement, arrivalMs) : null
          })
        : null
    Object.assign(status, {
      airport: where,
      ground,
      want: d.want,
      reason: d.reason,
      // nothing to tell when the pilot chose to ignore the big puddles
      puddles: statusPuddles,
      snow: snowStatus,
      rwycc: rwyccStatus,
      drying: choices.drying,
      groundMode: moment.mode,
      moment: moment.mode === 'sim' ? new Date(when).toISOString() : null,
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
    const snowKey = `${where ?? ''}|${snowStatus.mode}|${simWantedWet ? 1 : 0}`
    if (snowKey !== lastSnowNote) {
      lastSnowNote = snowKey
      const place = where ?? 'In flight'
      const cm = hereMatch?.depthCm
      const cmText = cm !== null && cm !== undefined ? `${cm < 10 ? cm.toFixed(1) : Math.round(cm)} cm` : ''
      if (snowStatus.mode === 'snowing' && pavementC <= 0 && simWantedWet) {
        say(`${place}: snowing, the sim set the ground wet, held at ${ground.toFixed(1)}.`)
      } else if (snowStatus.mode === 'frozen' && cmText) {
        say(`${place}: snow ${cmText} at ${Math.round(hereAirC)} C, ground kept dry so the snow shows.`)
      } else if (snowStatus.mode === 'freezing' && cmText) {
        say(`${place}: snow ${cmText} at ${Math.round(hereAirC)} C, ground kept at ${ground.toFixed(1)} so the snow shows.`)
      } else if (snowStatus.mode === 'thawing' && cmText) {
        say(`${place}: snow ${cmText} melting at ${Math.round(hereAirC)} C, melt water wets the ground.`)
      }
    }
    if (d.reason !== lastReason || Date.now() - lastSaid > 5 * 60_000) {
      lastReason = d.reason
      lastSaid = Date.now()
      say(`${where ?? 'In flight'}: ground ${ground.toFixed(1)} of 10${d.want === null ? '' : `, should be ${d.want.toFixed(1)}`}. ${d.reason}`)
    }
    if (Date.now() - lastSample >= 10_000) {
      lastSample = Date.now()
      flight.sample({
        simTime: new Date(r.simMs).toISOString(),
        airport: where,
        onGround: r.onGround,
        aglFt: Math.round(r.aglFt),
        ground,
        want: d.want,
        reason: d.reason,
        simWet: r.condition,
        rainMmH: r.rateMmH,
        tempC: Math.round(r.tempC * 10) / 10,
        pavementC: Math.round(pavementC * 10) / 10,
        precipState: r.precipState,
        snowMm: Math.round(hereSnowMm * 100) / 100,
        iceMm: Math.round(hereIceMm * 100) / 100,
        meltMmH: Math.round(hereMeltMmH * 100) / 100,
        realSnow: choices.realSnow
      })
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
