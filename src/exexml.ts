/**
 * The sim's startup list (exe.xml): adding and removing Evaporate's own entry without touching anything else in it.
 */
export const NAME = 'Evaporate'

export type ListEncoding = 'utf8' | 'latin1' | 'utf16le'

/** Whether the startup list can hold this path: an older kind of list (windows-1252) has no room for every letter. */
export const fitsList = (program: string, encoding: ListEncoding): boolean => encoding !== 'latin1' || !/[^\x00-\xff]/.test(program)

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** Our own entry, with the lines around it. Other entries are never matched: the name must be inside the same block. */
const OURS = /[ \t]*<Launch\.Addon>(?:(?!<\/Launch\.Addon>)[\s\S])*?<Name>\s*Evaporate\s*<\/Name>[\s\S]*?<\/Launch\.Addon>[ \t]*(?:\r?\n)?/gi

const EMPTY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<SimBase.Document Type="Launch" version="1,0">',
  '  <Descr>Launch</Descr>',
  '  <Filename>exe.xml</Filename>',
  '  <Disabled>False</Disabled>',
  '  <Launch.ManualLoad>False</Launch.ManualLoad>',
  '</SimBase.Document>',
  ''
].join('\r\n')

/** The list without our entry. */
export const withoutEntry = (xml: string): string => xml.replace(OURS, '')

/**
 * The list with exactly one entry of ours, starting the program at this path (with this command line, when there is one:
 * the sim passes it on as it is, so a path with spaces in it needs its own quotes). A missing list is made.
 */
export function withEntry(xml: string | null, program: string, commandLine?: string): string {
  const source = xml !== null && xml.trim().length > 0 ? xml : EMPTY
  const base = withoutEntry(source)
  const closeTag = /<\/SimBase\.Document>/gi
  let end = -1
  let m: RegExpExecArray | null
  while ((m = closeTag.exec(base)) !== null) end = m.index
  if (end < 0) throw new Error('exe.xml is not the kind of file I know, so I did not change it')
  const nl = base.includes('\r\n') ? '\r\n' : '\n'
  const lines = ['  <Launch.Addon>', `    <Name>${NAME}</Name>`, '    <Disabled>False</Disabled>', '    <ManualLoad>False</ManualLoad>', `    <Path>${escape(program)}</Path>`]
  // the same way other programs write theirs: the command line, and no window of its own
  if (commandLine !== undefined) lines.push(`    <CommandLine>${escape(commandLine)}</CommandLine>`, '    <NewConsole>False</NewConsole>')
  const entry = [...lines, '  </Launch.Addon>', ''].join(nl)
  const before = base.slice(0, end)
  return `${before}${before.endsWith('\n') ? '' : nl}${entry}${base.slice(end)}`
}

/**
 * What uninstalling leaves behind, given the list now and the copy saved before installing (null: there was none).
 * Where nothing else changed since, the list goes back exactly as it was (or is deleted, if the install made it) and the
 * saved copy goes too; otherwise only our entry is taken out and the copy is kept.
 */
export function afterRemoval(current: string, saved: string | null): { list: string | null; keepSaved: boolean } {
  const cleaned = withoutEntry(current)
  const bare = (s: string): string => s.replace(/\s+/g, '')
  if (saved !== null) {
    const unchanged = bare(cleaned) === bare(saved) || (saved.trim().length === 0 && bare(cleaned) === bare(EMPTY))
    return unchanged ? { list: saved, keepSaved: false } : { list: cleaned, keepSaved: true }
  }
  return { list: bare(cleaned) === bare(EMPTY) ? null : cleaned, keepSaved: false }
}

/** The programs the list starts under our name. */
export const ourPrograms = (xml: string): string[] => (xml.match(OURS) ?? []).map((block) => /<Path>([\s\S]*?)<\/Path>/i.exec(block)?.[1]?.trim() ?? '')

/** The text of a startup list, whichever way the file was written (for reading only). */
export function decodeList(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8')
  const old = /encoding\s*=\s*["'](windows-1252|iso-8859-1)["']/i.test(bytes.subarray(0, 140).toString('latin1'))
  return bytes.toString(old ? 'latin1' : 'utf8')
}

const unescape = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

export interface OurEntry {
  /** The program the sim runs (node.exe, or evaporate-start.exe before version 1.1.1). */
  program: string
  /** The Evaporate folder it starts; null when the entry does not say. */
  folder: string | null
  disabled: boolean
}

/** Our entries in the list, read out: what the sim runs, from which Evaporate folder, and whether it is switched off. */
export const ourEntries = (xml: string): OurEntry[] =>
  (xml.match(OURS) ?? []).map((block) => {
    const tag = (name: string): string => unescape(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(block)?.[1]?.trim() ?? '')
    const program = tag('Path')
    const script = /^"?(.*?)[\\/]tools[\\/]launch\.cjs"?/i.exec(tag('CommandLine'))?.[1]
    const starter = /^(.*?)[\\/]helper[\\/]bin[\\/]evaporate-start\.exe$/i.exec(program)?.[1]
    return { program, folder: script ?? starter ?? null, disabled: /^true$/i.test(tag('Disabled')) }
  })
