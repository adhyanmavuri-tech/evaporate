// Installs or removes Evaporate for the sim: node tools/setup.ts install | uninstall   (install.bat, uninstall.bat)
// Install: builds the helper program (groundctl.exe) with the compiler built into Windows, copies the tablet app into the
// sim's Community folder and adds one entry to the sim's startup list (exe.xml, saved first as exe.xml.before-evaporate).
// It does that for every copy of the sim on this PC that has a Community folder: the Steam copy and the Microsoft Store or
// Xbox copy (see src/control/simfolder.ts). Until 1.2.2 it took only the first settings folder it found, so a settings file
// left behind by a Steam copy kept a Store copy from ever getting Evaporate. (Doing every copy was a player's contribution.)
// Install also adds the engine spray fix (Community\evaporate-spray-fix, see src/control/sprayfix.ts), made from each copy's
// own effect file. Uninstall takes the entry, the tablet app and the spray fix out again, from every copy, leaving the sim's files as they were. The sim must
// be closed for both (closing it also forgets everything the mod changed in its memory).
// EVAPORATE_SIM_DIR points at another sim settings folder (used to try this without touching the real one); with it, the spray
// fix only looks at EVAPORATE_SIM_PROGRAM_DIR (a stand-in for the sim's program folder), never at the real sim.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { buildFailure, buildHelper } from '../src/control/helper.ts'
import { copyAt, simCopies } from '../src/control/simfolder.ts'
import { editionOf } from '../src/control/simbuild.ts'
import { keepSprayFix, removeSprayFix, seenProgram, simFolders, simTemplates } from '../src/control/sprayfix.ts'
import type { SimCopy } from '../src/control/simfolder.ts'
import { afterRemoval, fitsList, ourPrograms, withEntry, type ListEncoding } from '../src/exexml.ts'
import { cleanSimbriefName } from '../src/simbrief.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const say = (words: string): void => console.log(words)
const stop = (words: string): never => {
  say(words)
  process.exit(1)
}

/** Every copy of the sim on this PC with a settings file (UserCfg.opt), or only the trial folder. */
function copies(): SimCopy[] {
  const trial = process.env.EVAPORATE_SIM_DIR
  const found = trial ? [copyAt(trial, 'the sim')].filter((c): c is SimCopy => c !== null) : simCopies()
  return found.length > 0 ? found : stop('I could not find Microsoft Flight Simulator 2024 on this PC. Start the sim once, close it, and run this again.')
}

/** The engine spray fix for one copy of the sim, from that copy's own effect file (see src/control/sprayfix.ts). */
function sprayFixFor(copy: SimCopy): string {
  try {
    let on = true
    try {
      on = (JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')) as { sprayFix?: unknown }).sprayFix !== false
    } catch {
      // no settings file yet: the fix is on
    }
    const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version
    const trial = process.env.EVAPORATE_SIM_DIR
    const program = process.env.EVAPORATE_SIM_PROGRAM_DIR
    // the Steam copy's effect file is in a Steam library, the Microsoft Store or Xbox copy's anywhere else
    const store = copy.name.includes('Store')
    const folders = trial ? (program ? [program] : []) : simFolders(seenProgram(root)).filter((f) => (editionOf(path.join(f, 'x')) === 'steam') !== store)
    const file = folders.map(simTemplates).find((f) => fs.existsSync(f)) ?? null
    return keepSprayFix(copy.community!, file, on, version).words
  } catch (e) {
    return `Engine spray fix not added: ${(e as Error).message}`
  }
}

const simRunning = (): boolean =>
  !process.env.EVAPORATE_SIM_DIR && execFileSync('tasklist', ['/FI', 'IMAGENAME eq FlightSimulator2024.exe', '/NH'], { encoding: 'utf8' }).includes('FlightSimulator2024')

/** exe.xml in its original encoding (UTF-8, UTF-8 BOM, Windows-1252, or UTF-16 LE BOM), so other entries stay as they are. */
function startupList(file: string): { text: string | null; encoding: ListEncoding; bom: Buffer | null } {
  if (!fs.existsSync(file)) return { text: null, encoding: 'utf8', bom: null }
  const bytes = fs.readFileSync(file)
  if (bytes.length === 0) return { text: '', encoding: 'utf8', bom: null }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.subarray(2).toString('utf16le'), encoding: 'utf16le', bom: Buffer.from([0xff, 0xfe]) }
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: bytes.subarray(3).toString('utf8'), encoding: 'utf8', bom: Buffer.from([0xef, 0xbb, 0xbf]) }
  }
  const encoding: ListEncoding = /encoding\s*=\s*["'](windows-1252|iso-8859-1)["']/i.test(bytes.subarray(0, 140).toString('latin1')) ? 'latin1' : 'utf8'
  return { text: bytes.toString(encoding), encoding, bom: null }
}

function writeList(file: string, text: string, encoding: ListEncoding, bom: Buffer | null): void {
  const payload = Buffer.from(text, encoding)
  fs.writeFileSync(file, bom ? Buffer.concat([bom, payload]) : payload)
}

function existingFolder(xml: string | null): string | null {
  if (!xml) return null
  const block = /<Launch\.Addon>(?:(?!<\/Launch\.Addon>)[\s\S])*?<Name>\s*Evaporate\s*<\/Name>[\s\S]*?<\/Launch\.Addon>/i.exec(xml)?.[0]
  if (!block) return null
  const cmd = /<CommandLine>([\s\S]*?)<\/CommandLine>/i.exec(block)?.[1]?.trim().replace(/^"|"$/g, '')
  if (cmd) return /tools[\\/]launch\.cjs$/i.test(cmd) ? path.dirname(path.dirname(cmd)) : path.dirname(cmd)
  const exe = /<Path>([\s\S]*?)<\/Path>/i.exec(block)?.[1]?.trim()
  return exe ? path.dirname(exe) : null
}

function save(file: string, text: string, encoding: ListEncoding, bom: Buffer | null): void {
  const copy = `${file}.before-evaporate`
  if (fs.existsSync(file) && !fs.existsSync(copy)) fs.copyFileSync(file, copy)
  writeList(file, text, encoding, bom)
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
const found = copies()

if (action === 'install') {
  // everything that can fail comes before the first change to the sim
  const targets = found.filter((c) => c.community !== null)
  if (targets.length === 0) stop('I could not find the sim\'s Community folder, so I changed nothing.')
  // The sim starts Evaporate's own Node.js (the one running this) on a small text script, tools\launch.cjs: there is no
  // starter program to build. (Version 1.1.0 built one, evaporate-start.exe, and one antivirus program flagged it by mistake.)
  const node = process.execPath
  const launcher = path.join(root, 'tools', 'launch.cjs')
  const lists = targets.map((copy) => {
    const file = path.join(copy.settings, 'exe.xml')
    const list = startupList(file)
    if (!fitsList(node, list.encoding) || !fitsList(launcher, list.encoding)) stop('This folder\'s path has letters the sim\'s startup list cannot hold, so I changed nothing. Move the folder to a path with plain letters (for example C:\\Evaporate) and run this again.')
    const previous = existingFolder(list.text)
    const replaced = previous !== null && path.resolve(previous).toLowerCase() !== path.resolve(root).toLowerCase() ? previous : null
    let added: string
    try {
      added = withEntry(list.text, node, `"${launcher}"`)
    } catch (e) {
      stop(`Could not update ${file}: ${(e as Error).message}. Open that file in Notepad to check if another add-on left it incomplete or broken, then run install.bat again.`)
    }
    const topDisabled = /<SimBase\.Document\b[^>]*>(?:(?!<Launch\.Addon>)[\s\S])*?<Disabled>\s*True\s*<\/Disabled>/i.test(added)
    return { copy, file, encoding: list.encoding, bom: list.bom, added, replaced, topDisabled }
  })
  say('Building the helper program...')
  try {
    buildHelper(root, true)
  } catch (e) {
    stop(`Could not build the helper program (${buildFailure(e)}), so I changed nothing in the sim. If an antivirus program stopped it, let it allow this folder and run install.bat again.`)
  }
  // the starter of version 1.1.0 is not used any more
  try {
    fs.rmSync(path.join(root, 'helper', 'bin', 'evaporate-start.exe'), { force: true })
  } catch {
    // in use, or held by an antivirus program: it does no harm there
  }
  await askSimbrief()
  say('Adding the tablet app...')
  const tabletIn = new Set<string>()
  for (const l of lists) {
    const community = l.copy.community!
    // two copies can share one Community folder: the tablet app goes in once
    if (!tabletIn.has(community.toLowerCase())) {
      tabletIn.add(community.toLowerCase())
      execFileSync(process.execPath, [path.join(root, 'tools', 'install-efb.mjs'), community], { stdio: 'inherit' })
      say(sprayFixFor(l.copy))
    }
    save(l.file, l.added, l.encoding, l.bom)
    if (l.topDisabled) {
      say(`Note: ${l.file} has <Disabled>True</Disabled> near the top, which stops MSFS from auto-starting add-ons. Change that top line to <Disabled>False</Disabled> if Evaporate does not start with the sim.`)
    }
    if (l.replaced) {
      say(`Replaced the previous Evaporate startup entry (from ${l.replaced}) with this copy. Only one copy runs at a time. To switch back, close the sim and run install.bat in your old folder.`)
    }
  }
  say(`Added to ${lists.map((l) => l.copy.name).join(' and ')}.`)
  for (const c of found.filter((c) => c.community === null)) say(`Left out ${c.name}: its settings name a Community folder that is not there (perhaps a copy that was uninstalled).`)
  say('Done. Evaporate now starts with the sim. Keep this folder where it is.')
} else {
  for (const c of found) {
    const listFile = path.join(c.settings, 'exe.xml')
    const copy = `${listFile}.before-evaporate`
    const list = startupList(listFile)
    // only a list Evaporate is in, or one it saved a copy of: the startup list of a copy it never went into stays untouched
    if (list.text !== null && (ourPrograms(list.text).length > 0 || fs.existsSync(copy))) {
      const saved = fs.existsSync(copy) ? startupList(copy).text : null
      const left = afterRemoval(list.text, saved)
      if (left.list === null) fs.rmSync(listFile)
      else writeList(listFile, left.list, list.encoding, list.bom)
      if (saved !== null && !left.keepSaved) fs.rmSync(copy)
      if (left.keepSaved) say(`The startup list of ${c.name} has changed since you installed, so I kept the copy saved before (exe.xml.before-evaporate).`)
    }
    if (c.community === null) continue
    const tablet = path.join(c.community, 'evaporate-efb')
    let ours = false
    try {
      ours = (JSON.parse(fs.readFileSync(path.join(tablet, 'manifest.json'), 'utf8')) as { creator?: string }).creator === 'Evaporate'
    } catch {
      // not there
    }
    if (ours) fs.rmSync(tablet, { recursive: true, force: true })
    removeSprayFix(c.community)
  }
  say('Removed from the sim: the startup entry, the tablet app and the engine spray fix. You can now delete this folder.')
}
