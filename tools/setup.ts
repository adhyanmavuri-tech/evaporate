// Installs or removes Evaporate for the sim: node tools/setup.ts install | uninstall   (install.bat, uninstall.bat)
// Install: builds the helper program (groundctl.exe) with the compiler built into Windows, copies the tablet app into the
// sim's Community folder and adds one entry to the sim's startup list (exe.xml, saved first as exe.xml.before-evaporate).
// Uninstall takes the entry and the tablet app out again, leaving the sim's files as they were. The sim must be closed
// for both (closing it also forgets everything the mod changed in its memory).
// EVAPORATE_SIM_DIR points at another sim settings folder (used to try this without touching the real one).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { afterRemoval, fitsList, withEntry } from '../src/exexml.ts'
import { cleanSimbriefName } from '../src/simbrief.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const say = (words: string): void => console.log(words)
const stop = (words: string): never => {
  say(words)
  process.exit(1)
}

/** The folder with the sim's settings (UserCfg.opt and exe.xml): Steam or Microsoft Store version. */
function simFolder(): string {
  const trial = process.env.EVAPORATE_SIM_DIR
  const places = trial
    ? [trial]
    : [
        path.join(process.env.APPDATA ?? '', 'Microsoft Flight Simulator 2024'),
        path.join(process.env.LOCALAPPDATA ?? '', 'Packages', 'Microsoft.Limitless_8wekyb3d8bbwe', 'LocalCache')
      ]
  return places.find((p) => fs.existsSync(path.join(p, 'UserCfg.opt'))) ?? stop('I could not find Microsoft Flight Simulator 2024 on this PC. Start the sim once, close it, and run this again.')
}

/** The sim's Community folder, from where its settings say the add-ons are. */
function communityFolder(sim: string): string {
  const found = /InstalledPackagesPath\s+"([^"]+)"/.exec(fs.readFileSync(path.join(sim, 'UserCfg.opt'), 'utf8'))?.[1]
  const community = found ? path.join(found, 'Community') : ''
  return community && fs.existsSync(community) ? community : stop('I could not find the sim\'s Community folder, so I changed nothing.')
}

const simRunning = (): boolean =>
  !process.env.EVAPORATE_SIM_DIR && execFileSync('tasklist', ['/FI', 'IMAGENAME eq FlightSimulator2024.exe', '/NH'], { encoding: 'utf8' }).includes('FlightSimulator2024')

/** exe.xml in whichever of the two encodings it says it uses, so other entries stay exactly as they are. */
function startupList(file: string): { text: string | null; encoding: 'utf8' | 'latin1' } {
  if (!fs.existsSync(file)) return { text: null, encoding: 'utf8' }
  const bytes = fs.readFileSync(file)
  const encoding = /encoding\s*=\s*["'](windows-1252|iso-8859-1)["']/i.test(bytes.subarray(0, 120).toString('latin1')) ? 'latin1' : 'utf8'
  return { text: bytes.toString(encoding), encoding }
}

function save(file: string, text: string, encoding: 'utf8' | 'latin1'): void {
  const copy = `${file}.before-evaporate`
  if (fs.existsSync(file) && !fs.existsSync(copy)) fs.copyFileSync(file, copy)
  fs.writeFileSync(file, text, encoding)
}

function build(output: string, sources: string[], ...more: string[]): void {
  const compiler = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  if (!fs.existsSync(compiler)) stop(`The Windows compiler is not at ${compiler}.`)
  fs.mkdirSync(path.join(root, 'helper', 'bin'), { recursive: true })
  execFileSync(compiler, ['/nologo', '/optimize', ...more, `/out:${path.join('helper', 'bin', output)}`, ...sources.map((s) => path.join('helper', 'src', s))], { cwd: root, stdio: 'inherit' })
}

async function askSimbrief(): Promise<void> {
  const file = path.join(root, 'settings.json')
  if (fs.existsSync(file) || !process.stdin.isTTY) return
  const ask = createInterface({ input: process.stdin, output: process.stdout })
  const typed = await ask.question('Your SimBrief name or Pilot ID, so your destination is prepared (optional: you can also enter it later in the tablet app. Press Enter to skip): ')
  ask.close()
  const name = cleanSimbriefName(typed)
  if (name === null) say('That has characters a SimBrief name or Pilot ID does not use, so I left it empty. You can enter it in the tablet app.')
  else if (name) fs.writeFileSync(file, `${JSON.stringify({ simbrief: name }, null, 2)}\n`)
}

const action = process.argv[2]
if (action !== 'install' && action !== 'uninstall') stop('Use: node tools/setup.ts install | uninstall')
if (Number(process.versions.node.split('.')[0]) < 24) stop(`Evaporate needs Node.js 24 or newer (this is ${process.versions.node}).`)
if (simRunning()) stop('Close Microsoft Flight Simulator first, then run this again.')
const sim = simFolder()
const community = communityFolder(sim)
const listFile = path.join(sim, 'exe.xml')
const list = startupList(listFile)
const tablet = path.join(community, 'evaporate-efb')

if (action === 'install') {
  // everything that can fail comes before the first change to the sim
  // The sim starts Evaporate's own Node.js (the one running this) on a small text script, tools\launch.cjs: there is no
  // starter program to build. (Version 1.1.0 built one, evaporate-start.exe, and one antivirus program flagged it by mistake.)
  const node = process.execPath
  const launcher = path.join(root, 'tools', 'launch.cjs')
  if (!fitsList(node, list.encoding) || !fitsList(launcher, list.encoding)) stop('This folder\'s path has letters the sim\'s startup list cannot hold, so I changed nothing. Move the folder to a path with plain letters (for example C:\\Evaporate) and run this again.')
  const added = withEntry(list.text, node, `"${launcher}"`)
  say('Building the helper program...')
  build('groundctl.exe', ['groundctl.cs', 'identity.cs'], '/platform:x64')
  // the starter of version 1.1.0 is not used any more
  try {
    fs.rmSync(path.join(root, 'helper', 'bin', 'evaporate-start.exe'), { force: true })
  } catch {
    // in use, or held by an antivirus program: it does no harm there
  }
  await askSimbrief()
  say('Adding the tablet app...')
  execFileSync(process.execPath, [path.join(root, 'tools', 'install-efb.mjs'), community], { stdio: 'inherit' })
  save(listFile, added, list.encoding)
  say('Done. Evaporate now starts with the sim. Keep this folder where it is.')
} else {
  if (list.text !== null) {
    const copy = `${listFile}.before-evaporate`
    const saved = fs.existsSync(copy) ? fs.readFileSync(copy).toString(list.encoding) : null
    const left = afterRemoval(list.text, saved)
    if (left.list === null) fs.rmSync(listFile)
    else fs.writeFileSync(listFile, left.list, list.encoding)
    if (saved !== null && !left.keepSaved) fs.rmSync(copy)
    if (left.keepSaved) say('Your startup list has changed since you installed, so I kept the copy saved before (exe.xml.before-evaporate).')
  }
  let ours = false
  try {
    ours = (JSON.parse(fs.readFileSync(path.join(tablet, 'manifest.json'), 'utf8')) as { creator?: string }).creator === 'Evaporate'
  } catch {
    // not there
  }
  if (ours) fs.rmSync(tablet, { recursive: true, force: true })
  say('Removed from the sim: the startup entry and the tablet app. You can now delete this folder.')
}
