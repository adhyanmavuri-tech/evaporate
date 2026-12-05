/**
 * Where the sim keeps its settings and its add-ons. The Steam copy keeps them under %APPDATA%, the Microsoft Store and Xbox
 * copy under %LOCALAPPDATA%\Packages\Microsoft.Limitless_8wekyb3d8bbwe\LocalCache. The sim's own settings file (UserCfg.opt)
 * says where its add-ons are, so that is asked first; the Steam default is only a guess for when it does not say.
 */
import fs from 'node:fs'
import path from 'node:path'

/** The two places the sim's settings (UserCfg.opt, exe.xml) can be: Steam, then the Microsoft Store and Xbox app. */
export const settingsFolders = (env: NodeJS.ProcessEnv = process.env): string[] => [
  path.join(env.APPDATA ?? '', 'Microsoft Flight Simulator 2024'),
  path.join(env.LOCALAPPDATA ?? '', 'Packages', 'Microsoft.Limitless_8wekyb3d8bbwe', 'LocalCache')
]

/** The Community folder, from where UserCfg.opt says the add-ons are, in whichever copy of the sim is on this PC. */
export function communityFolder(env: NodeJS.ProcessEnv = process.env, files: { read(file: string): string; exists(file: string): boolean } = { read: (f) => fs.readFileSync(f, 'utf8'), exists: fs.existsSync }): string {
  for (const folder of settingsFolders(env)) {
    try {
      const found = /InstalledPackagesPath\s+"([^"]+)"/.exec(files.read(path.join(folder, 'UserCfg.opt')))?.[1]
      const community = found ? path.join(found, 'Community') : ''
      if (community && files.exists(community)) return community
    } catch {
      // no settings file there: that copy of the sim is not on this PC
    }
  }
  return path.join(settingsFolders(env)[0]!, 'Packages', 'Community')
}
