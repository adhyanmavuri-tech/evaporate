/** Small time helpers. Everything is UTC milliseconds inside; local times are only for printing. */

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

/** 2026-11-22T20:00:00Z (no milliseconds when there are none). */
export function toIso(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z')
}

/**
 * Reads an ISO time. "2026-11-22T20:00:00Z" and "2026-11-22T12:00:00-08:00" are exact; a time with no zone
 * ("2026-11-22T20:00") is read as UTC, which is how the sim clock (zulu time) is written.
 */
export function parseIso(text: string): number {
  let t = text.trim().replace(' ', 'T')
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00'
  if (/T\d{2}:\d{2}$/.test(t)) t += ':00'
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(t)) t += 'Z'
  const ms = Date.parse(t)
  if (!Number.isFinite(ms)) throw new Error(`"${text}" is not a time I can read. Write it like 2026-11-22T20:00:00Z.`)
  return ms
}

export const floorToHour = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS
export const ceilToHour = (ms: number): number => Math.ceil(ms / HOUR_MS) * HOUR_MS

/** "HH:MM:SS" (also "-00:05:00" or "+01:00:00") to seconds. Returns null when it is not that shape. */
export function parseClock(text: unknown): number | null {
  if (typeof text !== 'string') return null
  const m = /^([+-])?(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text.trim())
  if (!m) return null
  const seconds = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)
  return m[1] === '-' ? -seconds : seconds
}

/** Local date and time for printing, such as "Sun 22 Nov 17:00". With no zone it prints UTC and says so. */
export function formatLocal(ms: number, timeZone: string | null | undefined, withDate = true): string {
  const zone = timeZone || 'UTC'
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(ms))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
  const time = `${get('hour')}:${get('minute')}`
  const text = withDate ? `${get('weekday')} ${get('day')} ${get('month')} ${time}` : time
  return timeZone ? text : `${text} UTC`
}

/** "about 3 hours", "about 40 minutes", "less than a minute". For plain-words messages. */
export function words(ms: number): string {
  const minutes = Math.round(Math.abs(ms) / MINUTE_MS)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 90) return `about ${minutes} minute${minutes === 1 ? '' : 's'}`
  const hours = Math.round(minutes / 6) / 10
  if (hours < 48) return `about ${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`
  const days = Math.round(hours / 2.4) / 10
  return `about ${Number.isInteger(days) ? days : days.toFixed(1)} days`
}
