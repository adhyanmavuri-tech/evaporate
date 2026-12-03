/**
 * settings.json: the few choices kept on this PC. This changes one of them and keeps the rest as they were.
 */
import fs from 'node:fs'

/**
 * The file's text with one choice changed, the others kept in their places. Null when the text is there but is not a
 * settings object (a typo, say): such a file is left alone and never written over.
 */
export function withSetting(text: string | null, key: string, value: string): string | null {
  const clean = (text ?? '').replace(/^﻿/, '').trim()
  let settings: Record<string, unknown> = {}
  if (clean !== '') {
    try {
      const parsed: unknown = JSON.parse(clean)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      settings = parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  return `${JSON.stringify({ ...settings, [key]: value }, null, 2)}\n`
}

/** Keeps one choice in the settings file (made if there is none). Says in words why when it could not. */
export function saveSetting(file: string, key: string, value: string): { saved: boolean; why: string } {
  try {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
    const next = withSetting(text, key, value)
    if (next === null) return { saved: false, why: 'settings.json is not something I can read, so I left it alone' }
    const temp = `${file}.new`
    fs.writeFileSync(temp, next)
    fs.renameSync(temp, file)
    return { saved: true, why: '' }
  } catch (e) {
    return { saved: false, why: `settings.json could not be written (${(e as Error).message})` }
  }
}
