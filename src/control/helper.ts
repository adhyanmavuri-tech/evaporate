/**
 * The helper program, helper\bin\groundctl.exe: install.bat builds it from helper\src with the compiler that comes with Windows.
 * Some antivirus programs remove it later. A player's bug files (GitHub issue 9) showed the sim starting Evaporate every time,
 * Evaporate reaching the sim, and then waiting for good, because the helper was gone ("spawn ...groundctl.exe ENOENT"), while the
 * tablet only said "Connecting". So when it is missing at start, Evaporate builds it again the same way (once per run), and when
 * it is still missing, or cannot start, the tablet and the log say so in words, with what to do.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** The helper's source files in helper\src, in the order the compiler is given them. */
export const HELPER_SOURCES = ['groundctl.cs', 'identity.cs']

/** Where the helper program is in an Evaporate folder. */
export function helperExe(root: string): string {
  return path.join(root, 'helper', 'bin', 'groundctl.exe')
}

/** The C# compiler that comes with Windows (.NET Framework 4). */
export function compilerPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
}

/** Builds helper\bin\groundctl.exe from helper\src. Throws when it cannot, with the compiler's own words when it has some. */
export function buildHelper(root: string, show = false, compiler = compilerPath()): void {
  if (!fs.existsSync(compiler)) throw new Error(`The Windows compiler is not at ${compiler}.`)
  fs.mkdirSync(path.join(root, 'helper', 'bin'), { recursive: true })
  const args = ['/nologo', '/optimize', '/platform:x64', `/out:${path.join('helper', 'bin', 'groundctl.exe')}`, ...HELPER_SOURCES.map((s) => path.join('helper', 'src', s))]
  execFileSync(compiler, args, { cwd: root, stdio: show ? 'inherit' : 'pipe', windowsHide: true, timeout: 120_000 })
}

/** The first line that says something, of a failed build (the compiler writes its errors to its output), at most 200 letters. */
export function buildFailure(e: unknown): string {
  const { stdout, message } = e as { stdout?: Buffer | string; message?: string }
  const text = `${stdout ? String(stdout) : ''}\n${message ?? ''}`
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => /error/i.test(l)) ?? text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? ''
  return line.length > 200 ? `${line.slice(0, 197)}...` : line
}

export type HelperCheck = { ok: true; rebuilt: boolean } | { ok: false; words: string }

/** Makes sure the helper is there, building it again when it is missing. `build` stands in for the compiler in tests. */
export function ensureHelper(root: string, build: (root: string) => void = (r) => buildHelper(r)): HelperCheck {
  const exe = helperExe(root)
  if (fs.existsSync(exe)) return { ok: true, rebuilt: false }
  let why = ''
  try {
    build(root)
  } catch (e) {
    why = buildFailure(e)
  }
  if (fs.existsSync(exe)) return { ok: true, rebuilt: true }
  return { ok: false, words: missingWords(exe, why) }
}

const WHAT_TO_DO = 'An antivirus program may have removed it: let your antivirus allow the Evaporate folder, then close the sim and run install.bat again.'

/** For the tablet and the log: the helper is missing and could not be built again. */
export function missingWords(exe: string, why = ''): string {
  return `Evaporate's helper program is missing (${exe})${why ? `, and building it again did not work (${why})` : ''}. ${WHAT_TO_DO}`
}

/** For the tablet and the log: the helper is there but could not start. */
export function blockedWords(exe: string, why: string): string {
  return `Evaporate's helper program (${exe}) could not start (${why}). An antivirus program may be blocking it: let your antivirus allow the Evaporate folder, then close the sim and run install.bat again.`
}

/** The words for a failed start of the helper (startEngine's error), or null when the helper did start (it then failed later on). */
export function helperProblem(exe: string, error: string): string | null {
  const m = /the engine could not start: (.*)$/.exec(error)
  if (!m) return null
  return fs.existsSync(exe) ? blockedWords(exe, m[1]!.trim()) : missingWords(exe)
}
