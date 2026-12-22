/**
 * What the running mod is doing, offered to the sim's tablet app on this PC only (http://127.0.0.1:8791/status), and the
 * few choices the tablet may change (/set?drying=real). Only one Evaporate can hold the port, so it also keeps two copies
 * from fighting over the sim.
 */
import http from 'node:http'
import { DEFAULT_CHOICES, type Choices } from './choices.ts'
import type { SimStatus } from './simbuild.ts'
import type { StartupStatus } from './startup.ts'
import type { RwyccStatus } from '../rwycc.ts'
import type { SnowStatus } from '../snow.ts'

export const STATUS_PORT = 8791

export interface Status {
  /** Evaporate version (for the tablet badge and bug reports). */
  version?: string
  /** "sim not supported": the sim is running but is not a program the mod knows (see simbuild.ts), so the mod changes nothing. */
  state: 'starting' | 'waiting for the sim' | 'connecting to the sim' | 'waiting for a flight' | 'sim not supported' | 'running' | 'paused' | 'stopped'
  airport: string | null
  ground: number | null
  want: number | null
  reason: string
  departure: string | null
  destination: string | null
  eta: string | null
  /** Distance still to go and the whole flight, km, when there is a plan. */
  toGoKm: number | null
  totalKm: number | null
  /** Rain falling in the sim on the aircraft, mm per hour (0 = none). */
  rain: number
  /** The sim's own wet reading, 0 or 1. */
  simWet: number
  /** How much of the big puddles' depth is left at this airport, 0 to 1; null when there are none (or none worth the name, or the pilot chose to ignore them). */
  puddles: number | null
  /** Structured Real Snow display data for the 2.0 beta tablet; null when unavailable. */
  snow?: SnowStatus | null
  /** Advisory Runway Condition Code (grooved + non-grooved) for aircraft EFB performance calculators; null when unavailable. */
  rwycc?: RwyccStatus | null
  /** The clock the ground dries by after it is set: the time passing in the sim, or the real time (also in `options`; kept for older tablets). */
  drying: 'sim' | 'real'
  /** What the ground is set for right now: the real time, or the date and time the sim shows (the pilot's choice, unless that date has no weather to follow). */
  groundMode: 'real' | 'sim'
  /** The date and time (ISO, UTC) the ground is worked out for while `groundMode` is "sim"; null otherwise. */
  moment: string | null
  /** What the pilot has chosen in the tablet app (sim time drying, damp big puddles, normal speed, on, auto unless chosen otherwise). */
  options: Choices
  /** Whether a SimBrief name or Pilot ID is saved. Never the name itself: this page is open to every program on this PC. */
  simbriefSaved: boolean
  /** What the helper says about the sim's program, without its path (this page is open to every program on this PC); null until it has said. */
  sim: SimStatus | null
  /** Whether the sim will start Evaporate by itself, and what to do when not (see startup.ts); null while there is nothing to say. */
  startup?: StartupStatus | null
  updated: string
  log: string[]
}

export const newStatus = (): Status => ({
  version: '2.1.1',
  state: 'starting',
  airport: null,
  ground: null,
  want: null,
  reason: 'Starting.',
  departure: null,
  destination: null,
  eta: null,
  toGoKm: null,
  totalKm: null,
  rain: 0,
  simWet: 0,
  puddles: null,
  snow: null,
  rwycc: null,
  drying: 'sim',
  groundMode: 'real',
  moment: null,
  options: { ...DEFAULT_CHOICES },
  simbriefSaved: false,
  sim: null,
  startup: null,
  updated: new Date().toISOString(),
  log: []
})

/** What the tablet (or anything else on this PC) may ask the running mod to change. */
export interface Controls {
  /** Changes one choice (for example drying=real). Returns the choices now in force, or null when it is not one the mod knows. */
  choose?: (name: string, value: string) => Choices | null
  /**
   * Keeps the SimBrief name or Pilot ID typed in the tablet app (an empty text removes it). Says in words what happened,
   * and never gives the name back. Null when the text is not a name.
   */
  simbrief?: (name: string) => { saved: boolean; words: string } | null
  /** Saves a scrubbed bug file locally (step 1 of the two-step Report a problem flow). */
  bugReport?: () => { ok: boolean; file?: string; words: string }
  /** Opens the GitHub beta bug form in the player's browser (step 2, only after explicit tap). */
  openReportForm?: () => { ok: boolean; url?: string; words: string }
  /**
   * Called the first time the tablet app asks for the status, and the first time anything else does (a web browser), with
   * the name the asker gives (its user agent, empty when none). The mod's log then shows whether the tablet could reach the
   * mod, also when a browser asked before it (issue 8).
   */
  seen?: (agent: string, tablet: boolean) => void
  /** The tablet app says how many of its questions in a row got no answer (see efb/Evaporate.js); 0 once it gets answers again. */
  missed?: (count: number) => void
}

/** Signs that have a plain spelling of their own; anything else outside plain ASCII becomes a space. */
const SPELLED: Record<string, string> = {
  '°': '',
  'ß': 'ss',
  'æ': 'ae',
  'Æ': 'AE',
  'œ': 'oe',
  'Œ': 'OE',
  'ø': 'o',
  'Ø': 'O',
  'ł': 'l',
  'Ł': 'L',
  'đ': 'd',
  'Đ': 'D',
  'ð': 'd',
  'Ð': 'D',
  'þ': 'th',
  'Þ': 'Th',
  'ı': 'i',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '–': '-',
  '—': '-',
  '…': '...',
  '×': 'x'
}

/**
 * Text as plain ASCII, for the sim's tablet: accents come off (Côte becomes Cote, Zürich Zurich), a few signs get their
 * plain spelling (5 °C becomes 5 C) and anything else becomes a space. A status with an accented airport name (Nice-Côte
 * d'Azur, issue 2) left the tablet showing "Not running" although the mod ran; its font has no such letters anyway.
 */
export function plainText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x00-\x7e]/g, (c) => SPELLED[c] ?? ' ')
}

/** JSON with every text in it made plain (see plainText), so every byte sent to the tablet is plain ASCII. */
export const plainJson = (body: unknown): string => JSON.stringify(body, (_key, value: unknown) => (typeof value === 'string' ? plainText(value) : value))

/**
 * Resolves with a close function, or null when another Evaporate already holds the port.
 * GET /status tells what the mod is doing. GET (or POST) /set?name=value changes one choice, for example /set?drying=real,
 * /set?puddles=wet, /set?speed=slower, /set?power=off or /set?look=soaked, and answers with the choices now in force.
 * GET (or POST) /simbrief?name=... keeps the pilot's SimBrief name or Pilot ID (/simbrief?name= removes it).
 */
export function serveStatus(status: Status, port = STATUS_PORT, controls: Controls = {}): Promise<(() => void) | null> {
  /** Who has asked for the status: the tablet app (its engine calls itself CoherentGT), and anything else. */
  const heardFrom = { tablet: false, other: false }
  /** The number of missed answers last passed on (0: none), and how often that was done: the log must not fill up with it. */
  let missedTold = 0
  let missedNotes = 0
  let lastBugMs = 0
  let lastFormMs = 0
  const server = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    res.setHeader('cache-control', 'no-store')
    let where: URL
    try {
      where = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.statusCode = 404
      res.end()
      return
    }
    const json = (code: number, body: unknown): void => {
      res.statusCode = code
      res.setHeader('content-type', 'application/json')
      res.end(plainJson(body))
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
    } else if (req.method === 'GET' && where.pathname.startsWith('/status')) {
      json(200, status)
      try {
        const agent = plainText(String(req.headers['user-agent'] ?? '')).slice(0, 160)
        const tablet = /coherent/i.test(agent)
        const who = tablet ? 'tablet' : 'other'
        if (!heardFrom[who]) {
          heardFrom[who] = true
          controls.seen?.(agent, tablet)
        }
        const missed = tablet && /^\d{1,6}$/.test(where.searchParams.get('missed') ?? '') ? Number(where.searchParams.get('missed')) : 0
        // said at 3 in a row, then each time it has doubled, and once when the answers come through again
        if (tablet && missedNotes < 20 && (missed ? missed >= 3 && missed >= missedTold * 2 : missedTold > 0)) {
          missedTold = missed
          missedNotes++
          controls.missed?.(missed)
        }
      } catch {
        // only a note for the log: it must never stop the mod
      }
    } else if ((req.method === 'GET' || req.method === 'POST') && where.pathname === '/set' && controls.choose) {
      const asked = [...where.searchParams.entries()]
      const done = asked.length === 1 ? controls.choose(asked[0]![0], asked[0]![1]) : null
      if (done) json(200, done)
      else json(400, { error: 'ask for one choice the mod knows, for example /set?drying=real' })
    } else if ((req.method === 'GET' || req.method === 'POST') && where.pathname === '/simbrief' && controls.simbrief) {
      const asked = [...where.searchParams.entries()]
      const done = asked.length === 1 && asked[0]![0] === 'name' ? controls.simbrief(asked[0]![1]) : null
      if (done) json(200, done)
      else json(400, { error: 'a SimBrief name or Pilot ID has letters, numbers, spaces, dots, dashes or underscores, up to 40: /simbrief?name=...' })
    } else if (req.method === 'POST' && where.pathname === '/bug-report' && controls.bugReport) {
      const nowMs = Date.now()
      if (nowMs - lastBugMs < 3000) {
        json(429, { ok: false, words: 'A bug file was just saved. Wait a moment before tapping again.' })
      } else {
        lastBugMs = nowMs
        const done = controls.bugReport()
        json(done.ok ? 200 : 500, done)
      }
    } else if (req.method === 'POST' && where.pathname === '/open-report-form' && controls.openReportForm) {
      const nowMs = Date.now()
      if (nowMs - lastFormMs < 3000) {
        json(429, { ok: false, words: 'Opening the report form already.' })
      } else {
        lastFormMs = nowMs
        const done = controls.openReportForm()
        json(done.ok ? 200 : 500, done)
      }
    } else {
      res.statusCode = 404
      res.end()
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)))
    server.listen(port, '127.0.0.1', () => resolve(() => server.close()))
  })
}
