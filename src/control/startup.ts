/**
 * Whether the sim will start Evaporate by itself: a look at the sim's startup list (exe.xml), which is only read here, never
 * changed. install.bat puts Evaporate on that list. It stops working when the folder is moved or renamed afterwards, or when
 * another add-on rewrites or breaks the list. Players then saw only "Not running" and nobody could tell why (issue 9), so the
 * log, the tablet and the bug file now say it in words, and what to do.
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeList, ourEntries } from '../exexml.ts'
import type { Edition } from './simbuild.ts'
import { settingsFolders, simCopies } from './simfolder.ts'

export type StartupState =
  | 'fine'
  | 'no list'
  | 'not in the list'
  | 'switched off'
  | 'whole list off'
  | 'other folder'
  | 'folder gone'
  | 'node gone'
  | 'damaged list'
  | 'not readable'

/** What the startup list of one copy of the sim says about Evaporate. */
export interface StartupCheck {
  /** In words ("the Steam copy"). */
  copy: string
  edition: Edition
  state: StartupState
  /** The folder the list starts, when it is not this one. For the log and bug files (which are cleaned), never for the tablet. */
  folder?: string
  /** When the list was last changed (ISO). */
  changed?: string
}

/** What the tablet may know (no folder: the status page is open to every program on this PC). */
export interface StartupStatus {
  ok: boolean
  words: string
}

/** The same folder, whatever its letters' case, and also through a link or a short name when it is there. */
function sameFolder(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p).toLowerCase()
    } catch {
      return path.resolve(p).toLowerCase()
    }
  }
  return real(a) === real(b)
}

/**
 * A list the sim cannot read to its end: an add-on's block that is never closed, or not exactly one closing line. A broken
 * list stops every add-on in it, and install.bat cannot always repair it.
 */
function damaged(xml: string): boolean {
  const count = (what: RegExp): number => (xml.match(what) ?? []).length
  return count(/<\/SimBase\.Document\s*>/gi) !== 1 || count(/<Launch\.Addon(?:\s[^>]*)?(?<!\/)>/gi) !== count(/<\/Launch\.Addon\s*>/gi)
}

/** What this startup list (null: there is none) says about the Evaporate in the folder `root`. */
export function checkList(list: string | null, root: string, exists: (file: string) => boolean = fs.existsSync): { state: StartupState; folder?: string } {
  if (list === null || list.trim() === '') return { state: 'no list' }
  // a part that is commented out does not count for the sim either
  const xml = list.replace(/<!--[\s\S]*?-->/g, '')
  if (damaged(xml)) return { state: 'damaged list' }
  const entries = ourEntries(xml)
  if (entries.length === 0) return { state: 'not in the list' }
  if (/<SimBase\.Document\b[^>]*>(?:(?!<Launch\.Addon>)[\s\S])*?<Disabled>\s*True\s*<\/Disabled>/i.test(xml)) return { state: 'whole list off' }
  const here = entries.find((e) => e.folder !== null && sameFolder(e.folder, root))
  if (!here) {
    const other = entries[0]!.folder
    if (other === null) return { state: 'other folder' }
    return { state: exists(other) ? 'other folder' : 'folder gone', folder: other }
  }
  if (here.disabled) return { state: 'switched off' }
  return { state: exists(here.program) ? 'fine' : 'node gone' }
}

/** Looks at the startup list of every copy of the sim on this PC. */
export function startupChecks(root: string, env: NodeJS.ProcessEnv = process.env): StartupCheck[] {
  const steam = settingsFolders(env)[0]
  return simCopies(env).map((c) => {
    const base = { copy: c.name, edition: (c.settings === steam ? 'steam' : 'store') as Edition }
    const file = path.join(c.settings, 'exe.xml')
    try {
      if (!fs.existsSync(file)) return { ...base, state: 'no list' as const }
      return { ...base, ...checkList(decodeList(fs.readFileSync(file)), root), changed: fs.statSync(file).mtime.toISOString() }
    } catch {
      return { ...base, state: 'not readable' as const }
    }
  })
}

/**
 * The check that counts for the sim that is running. Until it is known which copy that is (or when it is neither), a PC with
 * two copies is only complained about when neither would start Evaporate. Null: nothing to say.
 */
export function checkFor(checks: StartupCheck[], edition: Edition | null): StartupCheck | null {
  if (edition === 'steam' || edition === 'store') return checks.find((c) => c.edition === edition) ?? null
  return checks.find((c) => c.state === 'fine') ?? checks[0] ?? null
}

const AGAIN = 'Close the sim and run install.bat again from the Evaporate folder you use now.'

/** Why Evaporate will not start with the sim, and what to do, in plain words (no folder in them). */
const WORDS: Record<Exclude<StartupState, 'fine' | 'not readable'>, string> = {
  'no list': `The sim has no startup list (exe.xml). ${AGAIN}`,
  'not in the list': `It is not on the sim's startup list (exe.xml); another add-on may have rewritten it. ${AGAIN}`,
  'switched off': `It is switched off on the sim's startup list (exe.xml). ${AGAIN}`,
  'whole list off': "The sim's whole startup list is switched off. Close the sim, open exe.xml in Notepad and change the first Disabled from True to False.",
  'other folder': `The sim starts Evaporate from another folder. ${AGAIN}`,
  'folder gone': `The sim looks for Evaporate in a folder that is gone: it was moved, renamed or deleted. ${AGAIN}`,
  'node gone': `The Node.js it starts with is gone. ${AGAIN}`,
  'damaged list': "The sim's startup list (exe.xml) is damaged, perhaps by another add-on. Close the sim, repair exe.xml in Notepad, then run install.bat again."
}

/** For the tablet and the log; null when there is nothing to say (no check, or a list that could not be read). */
export function startupStatus(check: StartupCheck | null): StartupStatus | null {
  if (check === null || check.state === 'not readable') return null
  if (check.state === 'fine') return { ok: true, words: 'Evaporate starts with the sim.' }
  return { ok: false, words: `Evaporate will not start with the sim by itself. ${WORDS[check.state]}` }
}

/** The line a bug file shows: every copy of the sim on this PC, with the folder the list starts when it is another one. */
export function startupEntries(checks: StartupCheck[]): Record<string, string> {
  const one = (c: StartupCheck): string => {
    const answer = c.state === 'fine' ? 'yes' : c.state === 'not readable' ? 'unknown (the list could not be read)' : `NO (${c.state}${c.folder ? `: ${c.folder}` : ''})`
    return `${c.copy}: ${answer}${c.changed ? `, list changed ${c.changed}` : ''}`
  }
  return { 'Starts with the sim': checks.length > 0 ? checks.map(one).join('; ') : 'no copy of the sim found on this PC' }
}
