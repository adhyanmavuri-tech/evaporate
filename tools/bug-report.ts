// A bug file with the mod's log, the versions and what the mod saw of the sim's program:
//   node tools/bug-report.ts "what went wrong"      (or double-click bug-report.bat, which asks)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { communityFolder } from '../src/control/simfolder.ts'
import { startupChecks, startupEntries } from '../src/control/startup.ts'
import { gatherBug, scrubber, share, simLines } from '../src/reports.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const community = communityFolder()
const what = process.argv.slice(2).join(' ').trim()
if (!what) {
  console.log('Say in a few words what went wrong, in quotes. For example:\n  node tools/bug-report.ts "the tablet says waiting for a flight, and my flight is loaded"\nOr double-click bug-report.bat, which asks.')
  process.exit(1)
}
let settings: { simbrief?: string; reportsRepo?: string } = {}
try {
  settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^﻿/, ''))
} catch {
  // no settings file
}
const clean = scrubber({ names: settings.simbrief ? [settings.simbrief] : [] })
const file = gatherBug(root, community, what, new Date(), { startup: startupEntries(startupChecks(root)) })
if (settings.reportsRepo) {
  const done = await share(settings.reportsRepo, [file], `Bug: ${what.slice(0, 60)}`, clean)
  console.log(`${path.join(settings.reportsRepo, file.to)}\n${done.words}`)
} else {
  const local = path.join(root, 'logs', file.to)
  fs.mkdirSync(path.dirname(local), { recursive: true })
  fs.writeFileSync(local, clean(file.text))
  // a scan (scan-sim.bat) is only put in when its file is there
  const scanned = fs.existsSync(path.join(root, 'logs', 'sim-scan.txt'))
  console.log(
    `Saved ${local}\nYour Windows user name, computer name and e-mail addresses are taken out of it. Send it to the author, from the page where you got the mod.\nWhat the mod saw of your sim: ${clean(simLines(root).Sim ?? 'nothing')}${scanned ? '\nIt includes the scan of your sim (logs\\sim-scan.txt).' : ''}`
  )
}
