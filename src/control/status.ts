/**
 * What the running mod is doing, offered to the sim's tablet app on this PC only (http://127.0.0.1:8791/status), and the
 * few choices the tablet may change (/set?drying=real). Only one Evaporate can hold the port, so it also keeps two copies
 * from fighting over the sim.
 */
import http from 'node:http'
import { DEFAULT_CHOICES, type Choices } from './choices.ts'
import type { SimStatus } from './simbuild.ts'

export const STATUS_PORT = 8791

export interface Status {
  /** "sim not supported": the sim is running but is not a program the mod knows (see simbuild.ts), so the mod changes nothing. */
  state: 'starting' | 'waiting for the sim' | 'waiting for a flight' | 'sim not supported' | 'running' | 'paused' | 'stopped'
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
  updated: string
  log: string[]
}

export const newStatus = (): Status => ({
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
  drying: 'sim',
  groundMode: 'real',
  moment: null,
  options: { ...DEFAULT_CHOICES },
  simbriefSaved: false,
  sim: null,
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
}

/**
 * Resolves with a close function, or null when another Evaporate already holds the port.
 * GET /status tells what the mod is doing. GET (or POST) /set?name=value changes one choice, for example /set?drying=real,
 * /set?puddles=wet, /set?speed=slower, /set?power=off or /set?look=soaked, and answers with the choices now in force.
 * GET (or POST) /simbrief?name=... keeps the pilot's SimBrief name or Pilot ID (/simbrief?name= removes it).
 */
export function serveStatus(status: Status, port = STATUS_PORT, controls: Controls = {}): Promise<(() => void) | null> {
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
      res.end(JSON.stringify(body))
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
    } else if (req.method === 'GET' && where.pathname.startsWith('/status')) {
      json(200, status)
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
