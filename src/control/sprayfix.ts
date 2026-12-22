/**
 * Engine spray fix (2.1.1). The sim draws its wet-runway spray behind the engines, and the swirl under them, while engine 1's
 * fan turns at all (its rule is "(A:GENERAL ENG PCT MAX RPM:1, Percent) 0 >"), so the spray goes on after the engines are shut
 * down, for as long as the fans spin down. Evaporate keeps the ground wet after rain, so players see it more often.
 *
 * The fix is a small package of its own in the Community folder, evaporate-spray-fix, holding a copy of the sim's effect
 * templates (VFX.xml) in which those two effects show while any of engines 1 to 4 burns fuel instead. The copy is made on the player's
 * PC from the player's own sim, so no file of the sim is shipped with Evaporate, and the sim's own file is never changed:
 * deleting the folder undoes it. It is made again when the sim's file changes (a sim update), and taken away when the sim's
 * file no longer has the rule (then the fix is not needed, or not known to fit). settings.json "sprayFix": false takes it away.
 *
 * It reaches every aircraft that builds its effects from the sim's templates when it loads (PMDG's 777 does). An aircraft
 * whose behaviour files come pre-built (<ModelBehaviors Compiled="True">, as in iniBuilds' A350) carries its own copy of
 * the rule, which only its maker can change. MSFS 2020 has no engine water spray of its own, so its edition needs no fix.
 *
 * An existing package is only changed while the sim is closed (by the installer, or by the mod once the sim has closed): the
 * sim reads its packages when it starts, and a file changed under it could break its effects for the rest of that flight.
 *
 * MSFS 2024 locks the sim's own files under ModelBehaviorDefs: a Community file with the same path is ignored unless the
 * package's manifest names it under "globally_overriden_base_sim_files" (Asobo's spelling). The manifest names VFX.xml there,
 * written all in lower case as the sim's own package lists it,
 * and a package made before that line existed counts as out of date, so it is made again.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const SPRAY_PACKAGE = 'evaporate-spray-fix'
/** Where the templates are, inside the sim's package and inside ours. */
export const TEMPLATES = 'ModelBehaviorDefs/Asobo_EX1/Common/Exterior/Templates/VFX.xml'
/** The same path as the sim's own package lists it (all lower case), used in our layout.json and manifest. */
export const VFS_PATH = TEMPLATES.toLowerCase()
/** The two effects the fix changes; the dust and snow blasts keep the sim's own rule. */
export const SPRAY_TEMPLATES = ['ASOBO_ET_FX_LANDING_TARMAC_WET_BLAST', 'ASOBO_ET_FX_LANDING_TARMAC_WET_VORTEX']
export const FAN_TURNING = '(A:GENERAL ENG PCT MAX RPM:1, Percent) 0 &gt;'
/** Any of engines 1 to 4 burning fuel (an engine a plane does not have reads 0). */
export const BURNING_FUEL = '(A:GENERAL ENG COMBUSTION:1, Bool) (A:GENERAL ENG COMBUSTION:2, Bool) or (A:GENERAL ENG COMBUSTION:3, Bool) or (A:GENERAL ENG COMBUSTION:4, Bool) or'

/** The sim's templates with the two spray effects changed; null when either is missing or no longer has the rule. */
export function fixTemplates(xml: string): string | null {
  let out = xml
  for (const name of SPRAY_TEMPLATES) {
    const start = out.indexOf(`<Template Name="${name}">`)
    if (start < 0) return null
    const end = out.indexOf('</Template>', start)
    if (end < 0) return null
    const part = out.slice(start, end)
    if (!part.includes(FAN_TURNING)) return null
    out = out.slice(0, start) + part.split(FAN_TURNING).join(BURNING_FUEL) + out.slice(end)
  }
  return out
}

/** Where the sim's templates are, for a sim whose program (FlightSimulator2024.exe) is in this folder. */
export const simTemplates = (simFolder: string): string => path.join(simFolder, 'Packages', 'fs-base-aircraft-common', ...TEMPLATES.split('/'))

/** Steam's own folder, as Windows has it; Steam's default folder when Windows does not say. */
export function steamFolder(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const found = /SteamPath\s+REG_SZ\s+(.+)/.exec(out)?.[1]?.trim()
    if (found) return path.normalize(found)
  } catch {
    // no Steam on this PC
  }
  return path.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Steam')
}

/**
 * The folders the sim may be installed in on this PC, where its templates are: the sim's program folder the mod has seen
 * (logs/sim-build.json), Steam's libraries, then the Xbox app's folder on every drive.
 */
export function simFolders(seenProgram: string | null, steam: string = steamFolder(), exists: (f: string) => boolean = fs.existsSync, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): string[] {
  const libraries = [steam]
  try {
    for (const m of read(path.join(steam, 'steamapps', 'libraryfolders.vdf')).matchAll(/"path"\s+"([^"]+)"/g)) libraries.push(m[1]!.replace(/\\\\/g, '\\'))
  } catch {
    // no Steam libraries
  }
  const xbox = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((d) => `${d}:\\XboxGames\\Microsoft Flight Simulator 2024\\Content`)
  const all = [...(seenProgram ? [path.dirname(seenProgram)] : []), ...libraries.map((l) => path.join(l, 'steamapps', 'common', 'MSFS2024')), ...xbox]
  const seen = new Set<string>()
  return all.filter((f) => {
    const key = path.resolve(f).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return exists(simTemplates(f))
  })
}

/** The sim's program folder the mod last saw (logs/sim-build.json), or null. */
export function seenProgram(root: string): string | null {
  try {
    const p = (JSON.parse(fs.readFileSync(path.join(root, 'logs', 'sim-build.json'), 'utf8')) as { build?: { path?: unknown } }).build?.path
    return typeof p === 'string' && p ? p : null
  } catch {
    return null
  }
}

/** Whether the package in this folder was made by Evaporate (only those are ever taken away). */
function ours(pkg: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8')) as { creator?: string }).creator === 'Evaporate'
  } catch {
    return false
  }
}

/** The manifest key that lets a package replace one of the sim's locked files (spelled as Asobo spells it). */
export const OVERRIDE_KEY = 'globally_overriden_base_sim_files'

/** Whether the package in this folder already holds this fixed copy and declares it in its manifest. */
function current(pkg: string, fixed: string): boolean {
  try {
    if (fs.readFileSync(path.join(pkg, ...TEMPLATES.split('/')), 'utf8') !== fixed) return false
    if (!fs.existsSync(path.join(pkg, 'layout.json'))) return false
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8')) as Record<string, unknown>
    const declared = manifest[OVERRIDE_KEY]
    return manifest.creator === 'Evaporate' && Array.isArray(declared) && declared.includes(VFS_PATH)
  } catch {
    return false
  }
}

/** Takes the fix away from this Community folder; true when there was one of Evaporate's to take away. */
export function removeSprayFix(community: string): boolean {
  const pkg = path.join(community, SPRAY_PACKAGE)
  if (!ours(pkg)) return false
  fs.rmSync(pkg, { recursive: true, force: true })
  return true
}

/** MSFS wants a number-only package_version (2.0.0-beta.1 is 2.0.0.1). */
const packageVersion = (version: string): string => {
  const beta = /^(\d+\.\d+\.\d+)-beta\.(\d+)$/.exec(version)
  return beta ? `${beta[1]}.${beta[2]}` : /^\d+(\.\d+)*$/.test(version) ? version : '1.0.0'
}

export type SprayResult = 'made' | 'kept' | 'removed' | 'not needed' | 'off' | 'not found'

/**
 * Makes, keeps or takes away the fix in this Community folder, from the sim's templates (simFile, null when they were not
 * found). Call it only while the sim is closed, unless the package is not there yet.
 */
export function keepSprayFix(community: string, simFile: string | null, on: boolean, version: string): { result: SprayResult; words: string } {
  const pkg = path.join(community, SPRAY_PACKAGE)
  if (!on) {
    return removeSprayFix(community)
      ? { result: 'removed', words: 'Engine spray fix taken away, because settings.json says "sprayFix": false.' }
      : { result: 'off', words: 'Engine spray fix is off ("sprayFix": false in settings.json).' }
  }
  if (simFile === null) {
    return { result: 'not found', words: 'Engine spray fix: the sim\'s own effect file was not found, so nothing was changed. Evaporate tries again when it runs with the sim.' }
  }
  const fixed = fixTemplates(fs.readFileSync(simFile, 'utf8'))
  if (fixed === null) {
    const removed = removeSprayFix(community)
    return { result: 'not needed', words: `Engine spray fix: the sim's effect file no longer has the rule it changes${removed ? ', so the fix was taken away' : ', so it is not added'}.` }
  }
  const target = path.join(pkg, ...TEMPLATES.split('/'))
  if (current(pkg, fixed)) return { result: 'kept', words: 'Engine spray fix is up to date.' }
  if (fs.existsSync(pkg) && !ours(pkg)) {
    return { result: 'not found', words: `Engine spray fix: ${SPRAY_PACKAGE} in the Community folder was not made by Evaporate, so it was left alone.` }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, fixed)
  const st = fs.statSync(target)
  // Windows file time: 100 ns steps since 1601, too big for a JavaScript number, so written as exact digits
  const date = BigInt(Math.round(st.mtimeMs)) * 10000n + 116444736000000000n
  const layout = JSON.stringify({ content: [{ path: VFS_PATH, size: st.size, date: '__DATE__' }] }, null, 2).replace('"__DATE__"', String(date))
  fs.writeFileSync(path.join(pkg, 'layout.json'), layout)
  const manifest = {
    dependencies: [],
    content_type: 'MISC',
    title: 'Evaporate engine spray fix',
    manufacturer: '',
    creator: 'Evaporate',
    package_version: packageVersion(version),
    minimum_game_version: '1.0.0',
    release_notes: { neutral: { LastUpdate: '', OlderHistory: '' } },
    total_package_size: String(st.size + 1000).padStart(20, '0'),
    [OVERRIDE_KEY]: [VFS_PATH]
  }
  fs.writeFileSync(path.join(pkg, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return { result: 'made', words: `Engine spray fix made from this sim's own effect file (Community\\${SPRAY_PACKAGE}): the water spray behind the engines now stops when the engines stop burning fuel. It shows from the next sim start.` }
}

/** Whether keepSprayFix would change anything in this Community folder (so the mod only waits for the sim to close when it would). */
export function sprayFixNeeded(community: string, simFile: string | null, on: boolean): boolean {
  const pkg = path.join(community, SPRAY_PACKAGE)
  if (!on) return ours(pkg)
  if (simFile === null) return false
  const fixed = fixTemplates(fs.readFileSync(simFile, 'utf8'))
  if (fixed === null) return ours(pkg)
  if (fs.existsSync(pkg) && !ours(pkg)) return false
  return !current(pkg, fixed)
}

/** Whether MSFS 2024 is running on this PC. */
export function simIsRunning(): boolean {
  try {
    return execFileSync('tasklist', ['/FI', 'IMAGENAME eq FlightSimulator2024.exe', '/NH'], { encoding: 'utf8', windowsHide: true }).includes('FlightSimulator2024')
  } catch {
    return true // when unsure, act as if it runs: nothing is changed under it
  }
}
