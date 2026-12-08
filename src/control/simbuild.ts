/**
 * What the helper says about the sim's program, and what that means for Evaporate. The ground's record is known by the
 * exact bytes of one build of the sim (see helper/src/groundctl.cs). Any other build, even one with the same version
 * number (the Microsoft Store copy is not built like the Steam copy), is searched: the helper looks in the sim's own code for
 * where the ground is kept, and uses what it finds only when exactly one place fits (`found`, experimental). When it finds
 * nothing, the mod changes nothing and says so.
 */
import fs from 'node:fs'
import path from 'node:path'

/** What the helper says about the sim's program. */
export interface SimBuild {
  /**
   * Where the program file is. It can hold the Windows user name, so it goes into the log file and into bug files (which
   * are cleaned), never into the status the tablet reads: that page is open to every program on this PC.
   */
  path: string | null
  /**
   * The file version as Windows has it ("1,9,24,0" or "1.9.24.0"); null when it would not say. When the file properties have
   * none (the Microsoft Store and Xbox copy often has none), the helper of 1.2.2 and later reads it from the program's version
   * block, its manifest or its package folder's name.
   */
  version: string | null
  fileBytes: number | null
  imageBytes: number | null
  /** The time stamp in the program's header, as hex. */
  stamp: string | null
  /** The bytes (hex) found at the one spot the helper checks: they tell a near miss from a program that is quite different. */
  codeAtKnownSpot: string | null
  /** Where the ground's update code and its table are in the program ("0x3A03617"), once the helper has them (1.2.2 and later). */
  codeOffset?: string
  tableOffset?: string
}

export interface SimInfo {
  build: SimBuild
  /**
   * Whether the ground can be written in this sim. true: yes. false: it cannot be found. null: an older helper that does not
   * say, or (with `note`) a helper that has found the sim's ground code and is waiting for a flight, to see the ground's record.
   */
  supported: boolean | null
  /** The ground was found by searching this sim's code, not by the bytes of the build Evaporate was made for: experimental. */
  found?: boolean
  /** What is missing, in the helper's words, while `supported` is not true (never a place on this PC). */
  note?: string
}

export type Edition = 'steam' | 'store' | 'other'

/** What the tablet may know about the sim (no path). */
export interface SimStatus {
  version: string | null
  edition: Edition
  supported: boolean | null
  /** Said only when true: the ground was found by searching this sim's code (experimental). */
  found?: boolean
}

/** The one build Evaporate has been shown to work with. */
export const KNOWN_BUILD = { version: '1.9.24.0', edition: 'steam' as const }

/**
 * How many looks, ten seconds apart, must say the sim's program is not the one the mod knows before the mod says so: the
 * program may still be loading when the mod first looks, and a wrong alarm on a sim that works would be worse than a minute's wait.
 */
export const UNSUPPORTED_AFTER = 6

/** The number of looks in a row that found the sim's program unknown, after one more look. An older helper, which says nothing, never counts. */
export const strangeLooks = (before: number, info: SimInfo | null): number => (info?.supported === false ? before + 1 : 0)

const text = (x: unknown): string | null => (typeof x === 'string' && x.trim() !== '' ? x.trim() : null)
const count = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null)

/** The helper's `build` object as a SimBuild; null when it is not one, or says nothing at all (an older helper says nothing). */
export function parseBuild(x: unknown): SimBuild | null {
  if (typeof x !== 'object' || x === null) return null
  const o = x as Record<string, unknown>
  const b: SimBuild = { path: text(o.path), version: text(o.version), fileBytes: count(o.fileBytes), imageBytes: count(o.imageBytes), stamp: text(o.stamp), codeAtKnownSpot: text(o.codeAtKnownSpot) }
  const code = text(o.codeOffset)
  const table = text(o.tableOffset)
  if (code !== null) b.codeOffset = code
  if (table !== null) b.tableOffset = table
  return Object.values(b).every((v) => v === null) ? null : b
}

/** "1,9,24,0" and "1.9.24.0" are the same version. */
export const normalVersion = (v: string | null): string | null => (v === null ? null : v.replace(/\s*,\s*/g, '.').trim() || null)

/** Which store the sim came from, by where its program lives (Steam keeps games in steamapps, the Microsoft Store and Xbox app elsewhere). */
export function editionOf(file: string | null): Edition {
  const p = (file ?? '').toLowerCase().replace(/\//g, '\\')
  if (p.includes('\\steamapps\\')) return 'steam'
  if (p.includes('\\windowsapps\\') || p.includes('\\xboxgames\\') || p.includes('microsoft.limitless')) return 'store'
  return 'other'
}

export const editionWords = (e: Edition): string => (e === 'steam' ? 'Steam' : e === 'store' ? 'Microsoft Store or Xbox' : 'another store or folder')

/** The sim in a few words: "version 1.9.24.0, Steam". */
export const buildWords = (b: SimBuild): string => `version ${normalVersion(b.version) ?? 'unknown'}, ${editionWords(editionOf(b.path))}`

/** What the tablet may know about the sim. */
export const simStatus = (i: SimInfo): SimStatus => ({
  version: normalVersion(i.build.version),
  edition: editionOf(i.build.path),
  supported: i.supported,
  ...(i.found ? { found: true } : {})
})

/** Plain words, for the log and the tablet, about a sim Evaporate does not recognise and could not find the ground in. */
export function unsupportedWords(i: SimInfo): string {
  const version = normalVersion(i.build.version)
  const edition = editionOf(i.build.path)
  if (version === KNOWN_BUILD.version && edition === KNOWN_BUILD.edition) {
    return `Evaporate does not recognise this copy of the sim, so it changes nothing, although its version (${KNOWN_BUILD.version}, Steam) is the one it knows. Please send a bug report: the mod's page says how.`
  }
  const sameNumber = version === KNOWN_BUILD.version ? ': the same number from another store can still be a different program' : ''
  return `Evaporate looked through this copy of the sim for where it keeps the wet ground and could not find it, so it changes nothing. Yours is ${buildWords(i.build)}. Evaporate knows only version ${KNOWN_BUILD.version} from Steam for sure${sameNumber}. The mod's page says how to send a scan file, so that your copy can be added.`
}

/** Plain words, for the log, about a sim whose ground the helper found by searching the sim's own code. */
export const foundWords = (i: SimInfo): string =>
  `This copy of the sim (${buildWords(i.build)}) is not the one Evaporate was made for, but Evaporate found where it keeps the wet ground by searching the sim's own code. This is new and experimental: if the ground ever looks wrong, stop Evaporate and tell the author (the mod's page says how).`

/**
 * What the tablet says while the helper has found the sim's ground code but no ground record is in memory yet (no flight is
 * loaded), or cannot tell which of two records is the ground's. The helper's own note says which.
 */
export const searchingWords = (i: SimInfo): string =>
  `Waiting for a flight to load. This copy of the sim is not the one Evaporate was made for, so it is looking for the ground by searching the sim's code: ${i.note ?? 'not found yet'}.`

/** Keeps what the helper said about the sim, for bug files (logs/sim-build.json). */
export function writeSimBuild(file: string, info: SimInfo, now = new Date()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const found = info.found ? { found: true } : {}
  const note = info.note ? { note: info.note } : {}
  fs.writeFileSync(file, `${JSON.stringify({ when: now.toISOString(), supported: info.supported, ...found, ...note, edition: editionOf(info.build.path), build: info.build }, null, 2)}\n`)
}

/** The lines a bug file shows about the sim, from what writeSimBuild kept (anything else gives "not recorded"). */
export function simBuildEntries(raw: unknown): Record<string, string> {
  const o = typeof raw === 'object' && raw !== null ? (raw as { when?: unknown; supported?: unknown; found?: unknown; note?: unknown; build?: unknown }) : {}
  const build = parseBuild(o.build)
  if (!build) return { Sim: 'not recorded (the mod has not reached the sim on this PC)' }
  const found = o.found === true
  const check = found
    ? 'is not what Evaporate knows, but the ground was found by searching it (experimental)'
    : o.supported === true
      ? 'matches what Evaporate knows'
      : o.supported === false
        ? 'does NOT match what Evaporate knows'
        : typeof o.note === 'string'
          ? 'is not what Evaporate knows; the ground is being looked for'
          : 'not reported (older helper)'
  const program = [build.path ?? 'unknown place', build.fileBytes === null ? '' : `${build.fileBytes} bytes`, build.imageBytes === null ? '' : `${build.imageBytes} bytes in memory`, build.stamp ? `stamp ${build.stamp}` : ''].filter(Boolean).join(', ')
  return {
    Sim: `${buildWords(build)}; the sim's code ${check}`,
    'Sim program': program,
    'Bytes at the checked spot': build.codeAtKnownSpot ?? 'not read',
    ...(build.codeOffset || build.tableOffset ? { 'Ground found at': `update code ${build.codeOffset ?? 'unknown'}, table ${build.tableOffset ?? 'unknown'}` } : {}),
    ...(typeof o.note === 'string' && o.note.trim() !== '' ? { 'Search note': o.note.trim() } : {}),
    'Sim seen at': typeof o.when === 'string' ? o.when : 'unknown'
  }
}
