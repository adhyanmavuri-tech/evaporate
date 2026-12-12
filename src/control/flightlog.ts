/**
 * The flight log: one line every ten seconds while Evaporate runs, plus events (take-off, landing, problems), in
 * logs/flights/. At every landing and when it stops it writes a plain-words report next to it. If settings.json has an
 * "uploadUrl", the report is also sent there (off unless you set it; nothing else leaves the PC).
 */
import fs from 'node:fs'
import path from 'node:path'

export interface Sample {
  simTime: string
  airport: string | null
  onGround: boolean
  aglFt: number
  ground: number
  want: number | null
  reason: string
  simWet: number
  rainMmH: number
  tempC?: number
  pavementC?: number
  precipState?: number
  snowMm?: number
  iceMm?: number
  meltMmH?: number
  realSnow?: 'on' | 'off'
}

export interface FlightEvent {
  time: string
  what: string
}

export class FlightLog {
  readonly file: string
  readonly reportFile: string
  private readonly events: FlightEvent[] = []
  private samples = 0
  private biggestGap = 0
  private last: Sample | null = null
  private readonly started = new Date()

  constructor(dir: string, now = new Date()) {
    const stamp = now.toISOString().slice(0, 16).replace(/[:T]/g, '-')
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, `flight-${stamp}.jsonl`)
    this.reportFile = path.join(dir, `flight-${stamp}-report.txt`)
  }

  event(what: string): void {
    const e = { time: new Date().toISOString(), what }
    this.events.push(e)
    fs.appendFileSync(this.file, `${JSON.stringify({ event: e })}\n`)
  }

  sample(s: Sample): void {
    this.samples++
    this.last = s
    if (s.want !== null && s.rainMmH < 0.1) this.biggestGap = Math.max(this.biggestGap, Math.abs(s.want - s.ground))
    fs.appendFileSync(this.file, `${JSON.stringify(s)}\n`)
  }

  report(): string {
    const lines = [
      'Evaporate flight report',
      `Started ${this.started.toISOString()}, written ${new Date().toISOString()}`,
      `Readings kept: ${this.samples} (full detail in ${path.basename(this.file)})`,
      this.last
        ? `Now: ${this.last.airport ?? 'in flight'}, ground ${this.last.ground.toFixed(1)} of 10${this.last.want === null ? '' : ` (the weather says ${this.last.want.toFixed(1)})`}, sim wet reading ${this.last.simWet}`
        : 'No readings yet.',
      `Biggest difference between the ground and the weather's value (without rain falling): ${this.biggestGap.toFixed(1)}`,
      'What happened:',
      ...this.events.map((e) => `  ${e.time.slice(11, 19)}Z ${e.what}`)
    ]
    return `${lines.join('\n')}\n`
  }

  async save(uploadUrl: string | null): Promise<void> {
    const text = this.report()
    fs.writeFileSync(this.reportFile, text)
    if (!uploadUrl) return
    try {
      const r = await fetch(uploadUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: text, signal: AbortSignal.timeout(10_000) })
      this.event(r.ok ? 'report sent' : `report not accepted (${r.status})`)
    } catch (e) {
      this.event(`report not sent: ${(e as Error).message}`)
    }
  }
}
