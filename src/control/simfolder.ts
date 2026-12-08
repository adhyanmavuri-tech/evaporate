/**
 * Where the sim keeps its settings and its add-ons. The Steam copy keeps them under %APPDATA%, the Microsoft Store and Xbox
 * copy under %LOCALAPPDATA%\Packages\Microsoft.Limitless_8wekyb3d8bbwe\LocalCache. The sim's own settings file (UserCfg.opt)
 * says where its add-ons are, so that is asked first; the Steam default is only a guess for when it does not say.
 * A PC can have both copies, or a settings file left behind by a copy that was uninstalled: the installer puts Evaporate into
 * every copy it finds (see simCopies), so that a left-over Steam folder no longer hides the Store copy (1.2.2).
 */
import fs from 'node:fs'
import path from 'node:path'

/** How the disk is read here (the tests give a stand-in). */
export interface SimFiles {
  read(file: string): string
  exists(file: string): boolean
}

const realFiles: SimFiles = { read: (f) => fs.readFileSync(f, 'utf8'), exists: fs.existsSync }

/** The two places the sim's settings (UserCfg.opt, exe.xml) can be: Steam, then the Microsoft Store and Xbox app. */
export const settingsFolders = (env: NodeJS.ProcessEnv = process.env): string[] => [
  path.join(env.APPDATA ?? '', 'Microsoft Flight Simulator 2024'),
  path.join(env.LOCALAPPDATA ?? '', 'Packages', 'Microsoft.Limitless_8wekyb3d8bbwe', 'LocalCache')
]

/** The names of the two copies, in the order of settingsFolders, for what the installer says. */
const COPY_NAMES = ['the Steam copy', 'the Microsoft Store or Xbox copy']

/** One copy of the sim on this PC: the folder of its settings, and its Community folder (null when its settings name none that is there). */
export interface SimCopy {
  settings: string
  community: string | null
  /** In words, for what the installer says ("the Steam copy"). */
  name: string
}

/** The copy whose settings are in this folder; null when there is no settings file (UserCfg.opt) there. */
export function copyAt(folder: string, name: string, files: SimFiles = realFiles): SimCopy | null {
  let text: string
  try {
    text = files.read(path.join(folder, 'UserCfg.opt'))
  } catch {
    return null // no settings file there: that copy of the sim is not on this PC
  }
  const found = /InstalledPackagesPath\s+"([^"]+)"/.exec(text)?.[1]
  const community = found ? path.join(found, 'Community') : ''
  return { settings: folder, community: community && files.exists(community) ? community : null, name }
}

/** Every copy of the sim on this PC that has a settings file: Steam first, then the Microsoft Store or Xbox copy. */
export function simCopies(env: NodeJS.ProcessEnv = process.env, files: SimFiles = realFiles): SimCopy[] {
  return settingsFolders(env).flatMap((folder, i) => copyAt(folder, COPY_NAMES[i]!, files) ?? [])
}

/** The Community folder, from where UserCfg.opt says the add-ons are, in whichever copy of the sim is on this PC. */
export function communityFolder(env: NodeJS.ProcessEnv = process.env, files: SimFiles = realFiles): string {
  return simCopies(env, files).find((c) => c.community !== null)?.community ?? path.join(settingsFolders(env)[0]!, 'Packages', 'Community')
}
