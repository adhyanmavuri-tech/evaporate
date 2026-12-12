// Copies the tablet app into the sim's Community folder with the two files the sim needs (manifest.json and
// layout.json). Run: node tools/install-efb.mjs [community folder]      Remove it by deleting Community\evaporate-efb.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { communityFolder } from '../src/control/simfolder.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const version = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version
// MSFS manifest.json expects a numeric package_version (e.g. 2.0.0-beta.1 -> 2.0.0.1)
const betaMatch = /^(\d+\.\d+\.\d+)-beta\.(\d+)$/.exec(version)
const packageVersion = betaMatch ? `${betaMatch[1]}.${betaMatch[2]}` : version
// without a folder: the Community folder the sim's own settings name (Steam or Microsoft Store copy), as the mod finds it
const community = process.argv[2] ?? communityFolder()
if (!fs.existsSync(community)) {
  console.log('Community folder not found: ' + community)
  process.exit(1)
}
const pkg = path.join(community, 'evaporate-efb')
const files = [
  ['Evaporate.js', 'html_ui/efb_ui/efb_apps/Evaporate/Evaporate.js'],
  ['app-icon.svg', 'html_ui/efb_ui/efb_apps/Evaporate/Assets/app-icon.svg']
]
const content = []
let total = 0
for (const [from, to] of files) {
  const target = path.join(pkg, ...to.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.join(here, '..', 'efb', from), target)
  const st = fs.statSync(target)
  // Windows file time: 100 ns steps since 1601
  const date = BigInt(Math.round(st.mtimeMs)) * 10000n + 116444736000000000n
  content.push({ path: to, size: st.size, date: `__${date}__` })
  total += st.size
}
// the file time is too big for a JavaScript number, so it is written as exact digits
fs.writeFileSync(path.join(pkg, 'layout.json'), JSON.stringify({ content }, null, 2).replace(/"__(\d+)__"/g, '$1'))
const manifest = {
  dependencies: [],
  content_type: 'MISC',
  title: 'Evaporate EFB App',
  manufacturer: '',
  creator: 'Evaporate',
  package_version: packageVersion,
  minimum_game_version: '1.0.0',
  release_notes: { neutral: { LastUpdate: '', OlderHistory: '' } },
  total_package_size: String(total + 1000).padStart(20, '0')
}
fs.writeFileSync(path.join(pkg, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log(`installed ${content.length} files into ${pkg} (shows after the next sim start)`)
