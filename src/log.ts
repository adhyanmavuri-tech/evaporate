/**
 * The log, in plain words. One line per thing worth knowing, no code words. The program shows these lines on screen and the
 * command line also keeps them in logs/evaporate.log. Nothing here writes a file by itself: `write` is given in.
 */

import { formatLocal } from './time.ts'

export type Level = 'info' | 'note' | 'warning' | 'problem'

export interface LogLine {
  /** ms */
  t: number
  level: Level
  text: string
}

export interface Log {
  say(level: Level, text: string): void
  info(text: string): void
  note(text: string): void
  warn(text: string): void
  problem(text: string): void
  lines(): LogLine[]
  /** The lines as plain text, one per line, with the time in front. */
  toText(): string
}

const TAGS: Record<Level, string> = { info: '', note: 'Note: ', warning: 'Careful: ', problem: 'Problem: ' }

export function formatLine(line: LogLine): string {
  return `[${formatLocal(line.t, null).replace(' UTC', '')}] ${TAGS[line.level]}${line.text}`
}

export function createLog(o: { now?: () => number; write?: (line: string) => void } = {}): Log {
  const now = o.now ?? Date.now
  const kept: LogLine[] = []
  const say = (level: Level, text: string): void => {
    const line: LogLine = { t: now(), level, text }
    kept.push(line)
    o.write?.(formatLine(line))
  }
  return {
    say,
    info: (t) => say('info', t),
    note: (t) => say('note', t),
    warn: (t) => say('warning', t),
    problem: (t) => say('problem', t),
    lines: () => [...kept],
    toText: () => kept.map(formatLine).join('\n')
  }
}
