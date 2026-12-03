// A bug file with the log and the versions: npm run bug-report -- "what went wrong"
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gatherBug, scrubber, share } from '../src/reports.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const community = path.join(process.env.APPDATA ?? '', 'Microsoft Flight Simulator 2024', 'Packages', 'Community')
const what = process.argv.slice(2).join(' ').trim()
if (!what) {
  console.log('Use: npm run bug-report -- "what went wrong"')
  process.exit(1)
}
let settings: { simbrief?: string; reportsRepo?: string } = {}
try {
  settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8').replace(/^﻿/, ''))
} catch {
  // no settings file
}
const clean = scrubber({ names: settings.simbrief ? [settings.simbrief] : [] })
const file = gatherBug(root, community, what)
if (settings.reportsRepo) {
  const done = await share(settings.reportsRepo, [file], `Bug: ${what.slice(0, 60)}`, clean)
  console.log(`${path.join(settings.reportsRepo, file.to)}\n${done.words}`)
} else {
  const local = path.join(root, 'logs', file.to)
  fs.mkdirSync(path.dirname(local), { recursive: true })
  fs.writeFileSync(local, clean(file.text))
  console.log(`Saved ${local}`)
}
