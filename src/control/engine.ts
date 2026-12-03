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
}

interface Reply {
  ok: boolean
  error?: string
  ground?: { records: number; target: number; current: number } | null
}

export async function startEngine(exe = path.join(root, 'helper', 'bin', 'groundctl.exe')): Promise<Engine> {
  const child: ChildProcessWithoutNullStreams = spawn(exe, ['serve'], { windowsHide: true })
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
  const send = async (command: string): Promise<Reply> => {
    if (!alive) throw new Error('the engine is not running')
    const answer = reply()
    child.stdin.write(`${command}\n`)
    const r = await answer
    if (!r.ok) throw new Error(r.error ?? 'the engine refused')
    return r
  }
  const ready = await reply()
  if (!ready.ok) throw new Error(`The engine could not attach to the sim: ${ready.error}`)
  let last: Settings | null = null
  return {
    get alive() {
      return alive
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
