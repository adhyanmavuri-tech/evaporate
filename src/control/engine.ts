/**
 * Runs groundctl.exe in "serve" mode and talks to it, one line in, one line out. groundctl is the only part that
 * touches the sim: it reads and writes the ground's wetness and the two rain settings, and puts the sim's own settings
 * back when it stops.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Settings } from './controller.ts'
import { buildWords, parseBuild, type SimInfo } from './simbuild.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export interface Engine {
  set(settings: Settings): Promise<void>
  /** The ground's value in the sim now, or null when the ground record cannot be found. */
  ground(): Promise<number | null>
  /** Writes the ground's value (0 dry to 10 soaked). */
  setGround(value: number): Promise<void>
  /** Puts the sim's own settings back and stops. The ground then dries at the sim's own speed. */
  close(): Promise<void>
  readonly alive: boolean
  /** What the helper last said about the sim's program: null before it has said, or when it is an older helper that says nothing. */
  readonly sim: SimInfo | null
}

interface Reply {
  ok: boolean
  error?: string
  ground?: { records: number; target: number; current: number } | null
  /** Whether the ground can be written: true, false, or null while the helper has found the sim's ground code and waits for the ground's record. */
  supported?: boolean | null
  /** The ground was found by searching this sim's code, not by the bytes Evaporate knows. */
  found?: boolean
  /** What is missing while the ground is not found yet. */
  note?: string
  /** The sim's program (see simbuild.ts). */
  build?: unknown
}

/** `args` is what the helper is started with: "serve" (the other word is for tests that stand in for the helper). */
export async function startEngine(exe = path.join(root, 'helper', 'bin', 'groundctl.exe'), args: string[] = ['serve']): Promise<Engine> {
  const child: ChildProcessWithoutNullStreams = spawn(exe, args, { windowsHide: true })
  const waiting: ((r: Reply) => void)[] = []
  const early: Reply[] = []
  let alive = true
  createInterface({ input: child.stdout }).on('line', (line) => {
    let r: Reply
    try {
      r = JSON.parse(line) as Reply
    } catch {
      return
    }
    const next = waiting.shift()
    if (next) next(r)
    else early.push(r)
  })
  const exited = new Promise<void>((resolve) => {
    child.on('exit', () => {
      alive = false
      for (const w of waiting.splice(0)) w({ ok: false, error: 'the engine stopped' })
      resolve()
    })
    child.on('error', (e) => {
      alive = false
      for (const w of waiting.splice(0)) w({ ok: false, error: `the engine could not start: ${e.message}` })
      resolve()
    })
  })
  const reply = (): Promise<Reply> => {
    const r = early.shift()
    if (r) return Promise.resolve(r)
    if (!alive) return Promise.resolve({ ok: false, error: 'the engine stopped' })
    return new Promise((resolve) => waiting.push(resolve))
  }
  // what the helper says about the sim's program comes with its answers (the first one included, even when it is a refusal)
  let sim: SimInfo | null = null
  const learn = (r: Reply): void => {
    const build = parseBuild(r.build)
    if (build) {
      sim = { build, supported: typeof r.supported === 'boolean' ? r.supported : null }
      if (r.found === true) sim.found = true
      if (typeof r.note === 'string' && r.note.trim() !== '') sim.note = r.note.trim()
    }
  }
  const send = async (command: string): Promise<Reply> => {
    if (!alive) throw new Error('the engine is not running')
    const answer = reply()
    child.stdin.write(`${command}\n`)
    const r = await answer
    learn(r)
    if (!r.ok) throw new Error(r.error ?? 'the engine refused')
    return r
  }
  const ready = await reply()
  learn(ready)
  if (!ready.ok) throw new Error(`The engine could not attach to the sim: ${ready.error}${sim ? ` (the sim: ${buildWords((sim as SimInfo).build)})` : ''}`)
  let last: Settings | null = null
  return {
    get alive() {
      return alive
    },
    get sim() {
      return sim
    },
    async set(s) {
      if (!last || last.wet !== s.wet) await send(`set wet ${s.wet}`)
      if (!last || last.dry !== s.dry) await send(`set dry ${s.dry}`)
      last = { ...s }
    },
    async ground() {
      return (await send('get')).ground?.current ?? null
    },
    async setGround(value) {
      // five decimals: a long flight changes the ground by less than 0.0005 a second
      await send(`ground ${Math.min(10, Math.max(0, value)).toFixed(5)}`)
    },
    async close() {
      if (alive) {
        child.stdin.write('quit\n')
        child.stdin.end()
      }
      await exited
    }
  }
}
