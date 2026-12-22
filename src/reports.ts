/**
 * Flight logs and bug files for a GitHub repository of your own. They are copied into a folder that is a git copy of it
 * (settings.json "reportsRepo"), with personal details taken out first, then committed and sent with the git sign-in
 * already on this PC. Nothing leaves the PC while that folder has nowhere to send to.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { choicesFromSettings, type Choices } from './control/choices.ts'
import { simBuildEntries } from './control/simbuild.ts'
import { defaultAirportIndex } from './flight.ts'
import { buildHours, type MetarObs, type ModelData } from './history.ts'
import { HOUR_MS } from './time.ts'
import type { HourRecord } from './types.ts'

export const GITHUB_BUG_FORM_URL = 'https://github.com/adhyanmavuri-tech/evaporate/issues/new?template=beta-bug.yml'

export interface ReplaySnapshot {
  airport: string
  at: string
  surface: 'asphalt' | 'concrete'
  options: Choices
  hours: HourRecord[]
}

const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Takes personal details out of a text: the Windows user folder and name (and each part of it), the computer's name,
 * e-mail addresses, the SimBrief name and Pilot ID, and passwords or keys written into web addresses. `names` are
 * further words to hide, such as the SimBrief name from the settings.
 */
export function scrubber(o: { user?: string; host?: string; names?: string[] } = {}): (text: string) => string {
  const user = o.user ?? os.userInfo().username
  const host = o.host ?? os.hostname()
  const hide = [user, ...user.split(/[\s._-]+/), host, ...(o.names ?? [])].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length)
  return (text) => {
    let t = text
      // any Windows user folder, however its slashes are written
      .replace(/(Users(?:\\+|\/|%5C)+)[^\\/"'\r\n]+/gi, '$1<user>')
      // a name and password, or a key, written into a web address
      .replace(/(:\/\/)[^\/\s"'<>]+@/g, '$1<hidden>@')
      .replace(/([?&](?:api[_-]?key|key|(?:access[_-]?)?token|secret|password|auth|sig(?:nature)?)=)[^&\s"']+/gi, '$1<hidden>')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g, '<email>')
      .replace(/\b(user(?:name|id)=)[^&\s"']+/gi, '$1<hidden>')
      .replace(/\b(user[_-]?id["']?\s*[:=]\s*["']?)\d+/gi, '$1<hidden>')
      .replace(/\b(pilot[ _-]?id\W{0,4})\d+/gi, '$1<hidden>')
    for (const word of hide) t = t.replace(new RegExp(literal(word).replace(/ /g, '(?: |%20)'), 'gi'), '<hidden>')
    return t
  }
}

/** Who the commits are from: the mod, with a made-up address, so your own name and e-mail never go with them. */
const AS_THE_MOD = {
  GIT_AUTHOR_NAME: 'Evaporate',
  GIT_AUTHOR_EMAIL: 'evaporate@localhost.invalid',
  GIT_COMMITTER_NAME: 'Evaporate',
  GIT_COMMITTER_EMAIL: 'evaporate@localhost.invalid'
}

function git(repo: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repo, ...args],
      // never ask for a password in the middle of a flight: without a stored sign-in it simply fails and waits
      { env: { ...process.env, ...AS_THE_MOD, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeout: 60_000, windowsHide: true },
      (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout))
    )
  })
}

export interface ReportFile {
  /** Where it goes in the reports folder, for example logs/flight-....jsonl */
  to: string
  text: string
}

/** Saves the files into the reports folder (cleaned), commits them and, when the folder is linked to GitHub, sends them. */
export async function share(repo: string, files: ReportFile[], message: string, clean = scrubber()): Promise<{ sent: boolean; words: string }> {
  if (!fs.existsSync(path.join(repo, '.git'))) return { sent: false, words: 'The reports folder is not there, so nothing was saved to it.' }
  for (const f of files) {
    const target = path.join(repo, f.to)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, clean(f.text))
  }
  try {
    // only the files written just now are committed, whatever else may be lying in the folder
    const paths = files.map((f) => f.to)
    await git(repo, 'add', '--', ...paths)
    if ((await git(repo, 'diff', '--cached', '--name-only', '--', ...paths)).trim()) await git(repo, 'commit', '--quiet', '-m', clean(message), '--', ...paths)
    if (!(await git(repo, 'remote')).trim()) return { sent: false, words: 'Saved in the reports folder; it is not linked to GitHub yet.' }
    try {
      await git(repo, 'push', '--quiet', '-u', 'origin', 'HEAD')
    } catch {
      // something was added on GitHub meanwhile: take it in first
      const branch = (await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
      try {
        await git(repo, 'pull', '--quiet', '--rebase', '--autostash', 'origin', branch)
      } catch (e) {
        await git(repo, 'rebase', '--abort').catch(() => {}) // the folder is never left half way
        throw e
      }
      await git(repo, 'push', '--quiet', '-u', 'origin', 'HEAD')
    }
    return { sent: true, words: 'Sent to your GitHub reports.' }
  } catch (e) {
    return { sent: false, words: `Saved in the reports folder, but not sent (it goes with the next one): ${clean((e as Error).message).split('\n')[0]}` }
  }
}

/** The versions that matter when something goes wrong. */
export function versions(root: string, community: string): Record<string, string> {
  const read = (file: string, key: string): string => {
    try {
      return String((JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>)[key] ?? 'unknown')
    } catch {
      return 'not found'
    }
  }
  return {
    Evaporate: read(path.join(root, 'package.json'), 'version'),
    Node: process.versions.node,
    Windows: os.release(),
    'iniBuilds A350': read(path.join(community, 'inibuilds-aircraft-a350', 'manifest.json'), 'package_version')
  }
}

/** What the helper last said about the sim's program (the mod keeps it in logs/sim-build.json), as lines for a bug file. */
export function simLines(root: string): Record<string, string> {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, 'logs', 'sim-build.json'), 'utf8'))
  } catch {
    raw = undefined
  }
  return simBuildEntries(raw)
}

/** Keeps only the eight safe Evaporate options (never SimBrief, repo paths, or URLs). */
export function safeChoices(c: Partial<Choices> | Record<string, unknown>): Choices {
  return choicesFromSettings({
    groundFor: typeof c.groundFor === 'string' ? c.groundFor : undefined,
    dryingClock: typeof (c as Record<string, unknown>).drying === 'string' ? String((c as Record<string, unknown>).drying) : typeof (c as Record<string, unknown>).dryingClock === 'string' ? String((c as Record<string, unknown>).dryingClock) : undefined,
    dryingSpeed: typeof (c as Record<string, unknown>).speed === 'string' ? String((c as Record<string, unknown>).speed) : typeof (c as Record<string, unknown>).dryingSpeed === 'string' ? String((c as Record<string, unknown>).dryingSpeed) : undefined,
    puddleLook: typeof (c as Record<string, unknown>).puddles === 'string' ? String((c as Record<string, unknown>).puddles) : typeof (c as Record<string, unknown>).puddleLook === 'string' ? String((c as Record<string, unknown>).puddleLook) : undefined,
    realSnow: typeof c.realSnow === 'string' ? c.realSnow : undefined,
    snowPatches: typeof c.snowPatches === 'string' ? c.snowPatches : undefined
  })
}

/** Reads only the safe Evaporate options from settings.json on disk (falling back to defaults). */
export function safeOptionsFromDisk(root: string): Choices {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
    return choicesFromSettings(raw)
  } catch {
    return choicesFromSettings({})
  }
}

/** Builds a compact last-72h weather snapshot from logs/weather-cache/ for offline replay. */
export function readWeatherSnapshot(
  root: string,
  opts: { airport?: string | null; atMs?: number; surface?: 'asphalt' | 'concrete'; options: Choices }
): ReplaySnapshot | null {
  const dir = path.join(root, 'logs', 'weather-cache')
  let entries: string[]
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    return null
  }
  if (entries.length === 0) return null

  const pickIcao = (): string | null => {
    const want = opts.airport?.trim().toUpperCase()
    if (want && (entries.includes(`model-${want}.json`) || entries.includes(`reports-${want}.json`))) return want
    let best: { icao: string; mtime: number } | null = null
    for (const f of entries) {
      const m = /^(?:model|reports)-([A-Z0-9]{3,4})\.json$/i.exec(f)
      if (!m) continue
      try {
        const mtime = fs.statSync(path.join(dir, f)).mtimeMs
        if (!best || mtime > best.mtime) best = { icao: m[1]!.toUpperCase(), mtime }
      } catch {
        // ignore unreadable cache file
      }
    }
    return best?.icao ?? null
  }

  const icao = pickIcao()
  if (!icao) return null

  const readCache = <T>(name: string): T | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as { data?: T }
      return parsed.data ?? null
    } catch {
      return null
    }
  }

  const model = readCache<ModelData>(`model-${icao}`)
  const obs = readCache<MetarObs[]>(`reports-${icao}`) ?? []
  if (!model && obs.length === 0) return null

  const latestModelEnd = model?.hours.length ? model.hours[model.hours.length - 1]!.end : 0
  const latestObsEnd = obs.length ? obs[obs.length - 1]!.t : 0
  const atMs = opts.atMs ?? (Math.max(latestModelEnd, latestObsEnd) || Date.now())
  const fromMs = atMs - 72 * HOUR_MS
  const toMs = atMs

  let site = { lat: 0, lon: 0 }
  if (!model) {
    try {
      const ref = defaultAirportIndex().find(icao)
      if (ref) site = { lat: ref.lat, lon: ref.lon }
    } catch {
      // ignore if airports index is unavailable
    }
  }

  const built = buildHours(obs, model, { icao, site, fromMs, toMs, nowMs: atMs })
  if (built.hours.length === 0) return null
  return {
    airport: icao,
    at: new Date(atMs).toISOString(),
    surface: opts.surface ?? 'asphalt',
    options: safeChoices(opts.options),
    hours: built.hours.slice(-72)
  }
}

/** A bug file: what happened, the versions, options, log tail, flight report/samples, weather snapshot and optional sim scan. */
export function bugFile(o: {
  what: string
  versions: Record<string, string>
  options?: Choices
  runLog: string
  flightReport?: string
  flightTail?: string
  snapshot?: ReplaySnapshot | null
  includeSnapshot?: boolean
  scan?: string
  now?: Date
}): ReportFile {
  const when = (o.now ?? new Date()).toISOString()
  const block = (text: string, lang = ''): string => [`\`\`\`${lang}`, text.trim() || '(empty)', '```'].join('\n')
  const optionLines = o.options
    ? [
        '## Evaporate options',
        [
          `- groundFor: ${o.options.groundFor}`,
          `- drying: ${o.options.drying}`,
          `- speed: ${o.options.speed}`,
          `- puddles: ${o.options.puddles}`,
          `- look: ${o.options.look}`,
          `- power: ${o.options.power}`,
          `- realSnow: ${o.options.realSnow}`,
          `- snowPatches: ${o.options.snowPatches}`
        ].join('\n')
      ]
    : []
  const snapshotPart =
    o.snapshot !== undefined || o.includeSnapshot
      ? [
          '## Weather snapshot',
          o.snapshot ? block(JSON.stringify(o.snapshot), 'json replay-snapshot') : 'Weather snapshot: not loaded yet'
        ]
      : []
  const parts = [
    `# Bug: ${o.what.trim().split('\n')[0]?.slice(0, 100)}`,
    `When: ${when}`,
    Object.entries(o.versions)
      .map(([name, v]) => `- ${name}: ${v}`)
      .join('\n'),
    ...optionLines,
    '## What happened',
    o.what.trim(),
    "## The end of the mod's log",
    block(o.runLog.trimEnd().split(/\r?\n/).slice(-200).join('\n')),
    ...(o.flightReport ? ['## The last flight report', block(o.flightReport)] : []),
    ...(o.flightTail?.trim() ? ['## Recent flight samples (last 60 lines)', block(o.flightTail.trimEnd().split(/\r?\n/).slice(-60).join('\n'))] : []),
    ...snapshotPart,
    ...(o.scan?.trim() ? ['## A scan of the sim (scan-sim.bat)', block(o.scan.trimEnd().split(/\r?\n/).slice(0, 300).join('\n'))] : [])
  ]
  return { to: `bugs/bug-${when.slice(0, 19).replace(/[:T]/g, '-')}.md`, text: `${parts.join('\n\n')}\n` }
}

export interface GatherBugExtra {
  options?: Choices
  airport?: string | null
  atMs?: number
  surface?: 'asphalt' | 'concrete'
  hours?: readonly HourRecord[]
  /** Whether the sim starts the mod by itself (startupEntries in control/startup.ts), read by whoever asks for the bug file. */
  startup?: Record<string, string>
}

/** Gathers what a bug file needs from the mod's folder. */
export function gatherBug(root: string, community: string, what: string, now = new Date(), extra: GatherBugExtra = {}): ReportFile {
  const text = (file: string): string => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return ''
    }
  }
  const flights = path.join(root, 'logs', 'flights')
  let flightReport: string | undefined
  let flightTail: string | undefined
  try {
    const names = fs.readdirSync(flights).sort()
    const newestReport = names.filter((f) => f.endsWith('-report.txt')).at(-1)
    flightReport = newestReport ? text(path.join(flights, newestReport)) : undefined
    const newestJsonl = names.filter((f) => f.startsWith('flight-') && f.endsWith('.jsonl')).at(-1)
    if (newestJsonl) {
      const rawTail = text(path.join(flights, newestJsonl))
      if (rawTail.trim()) flightTail = rawTail.trimEnd().split(/\r?\n/).slice(-60).join('\n')
    }
  } catch {
    flightReport = undefined
    flightTail = undefined
  }
  const options = extra.options
    ? { ...safeChoices(extra.options), look: extra.options.look, power: extra.options.power }
    : safeOptionsFromDisk(root)
  const snapshot: ReplaySnapshot | null =
    extra.hours && extra.hours.length > 0 && extra.airport
      ? {
          airport: extra.airport.toUpperCase(),
          at: new Date(extra.atMs ?? now.getTime()).toISOString(),
          surface: extra.surface ?? 'asphalt',
          options: safeChoices(options),
          hours: extra.hours.slice(-72)
        }
      : readWeatherSnapshot(root, { airport: extra.airport, atMs: extra.atMs, surface: extra.surface, options })
  return bugFile({
    what,
    versions: { ...versions(root, community), ...extra.startup, ...simLines(root) },
    options,
    runLog: text(path.join(root, 'logs', 'evaporate-run.log')),
    flightReport,
    flightTail,
    snapshot,
    includeSnapshot: true,
    scan: text(path.join(root, 'logs', 'sim-scan.txt')),
    now
  })
}

/** Saves a scrubbed bug file locally under logs/bugs/ and returns a safe relative path for the tablet. */
export function saveLocalBug(
  root: string,
  community: string,
  what: string,
  clean = scrubber(),
  extra: GatherBugExtra = {},
  now = new Date()
): { ok: boolean; file?: string; words: string } {
  try {
    const file = gatherBug(root, community, what, now, extra)
    const full = path.join(root, 'logs', file.to)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, clean(file.text))
    const rel = `logs/${file.to}`
    return { ok: true, file: rel, words: `Saved ${rel}. Personal details were removed.` }
  } catch (e) {
    return { ok: false, words: `Could not save bug file: ${clean((e as Error).message)}` }
  }
}
