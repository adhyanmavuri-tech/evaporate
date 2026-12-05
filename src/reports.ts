/**
 * Flight logs and bug files for a GitHub repository of your own. They are copied into a folder that is a git copy of it
 * (settings.json "reportsRepo"), with personal details taken out first, then committed and sent with the git sign-in
 * already on this PC. Nothing leaves the PC while that folder has nowhere to send to.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { simBuildEntries } from './control/simbuild.ts'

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

/** A bug file: what happened, the versions, the end of the mod's log, the last flight report and, if there is one, a scan of the sim. */
export function bugFile(o: { what: string; versions: Record<string, string>; runLog: string; flightReport?: string; scan?: string; now?: Date }): ReportFile {
  const when = (o.now ?? new Date()).toISOString()
  const block = (text: string): string => ['```', text.trim() || '(empty)', '```'].join('\n')
  const parts = [
    `# Bug: ${o.what.trim().split('\n')[0]?.slice(0, 100)}`,
    `When: ${when}`,
    Object.entries(o.versions)
      .map(([name, v]) => `- ${name}: ${v}`)
      .join('\n'),
    '## What happened',
    o.what.trim(),
    "## The end of the mod's log",
    block(o.runLog.trimEnd().split(/\r?\n/).slice(-200).join('\n')),
    ...(o.flightReport ? ['## The last flight report', block(o.flightReport)] : []),
    ...(o.scan?.trim() ? ['## A scan of the sim (scan-sim.bat)', block(o.scan.trimEnd().split(/\r?\n/).slice(0, 300).join('\n'))] : [])
  ]
  return { to: `bugs/bug-${when.slice(0, 19).replace(/[:T]/g, '-')}.md`, text: `${parts.join('\n\n')}\n` }
}

/** Gathers what a bug file needs from the mod's folder. */
export function gatherBug(root: string, community: string, what: string, now = new Date()): ReportFile {
  const text = (file: string): string => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return ''
    }
  }
  const flights = path.join(root, 'logs', 'flights')
  let flightReport: string | undefined
  try {
    const newest = fs
      .readdirSync(flights)
      .filter((f) => f.endsWith('-report.txt'))
      .sort()
      .at(-1)
    flightReport = newest ? text(path.join(flights, newest)) : undefined
  } catch {
    flightReport = undefined
  }
  return bugFile({ what, versions: { ...versions(root, community), ...simLines(root) }, runLog: text(path.join(root, 'logs', 'evaporate-run.log')), flightReport, scan: text(path.join(root, 'logs', 'sim-scan.txt')), now })
}
