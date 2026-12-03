/**
 * Keeps the last good weather answers on this PC (one small file per airport and kind), so that when a weather service
 * does not answer, the mod still knows what has happened. A cache that cannot be read or written is simply not used.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { WeatherCache } from './history.ts'

export function diskCache(dir: string, now: () => number = Date.now): WeatherCache {
  const file = (name: string): string => path.join(dir, `${name.replace(/[^A-Za-z0-9-]/g, '_')}.json`)
  return {
    async read<T>(name: string) {
      try {
        const saved = JSON.parse(await fs.readFile(file(name), 'utf8')) as { savedMs: number; data: T }
        return typeof saved.savedMs === 'number' ? saved : null
      } catch {
        return null
      }
    },
    async write<T>(name: string, data: T) {
      try {
        await fs.mkdir(dir, { recursive: true })
        // written aside first, so a crash never leaves a half file
        const temp = `${file(name)}.tmp`
        await fs.writeFile(temp, JSON.stringify({ savedMs: now(), data }))
        await fs.rename(temp, file(name))
      } catch {
        // not being able to save is not a reason to stop
      }
    }
  }
}
