/**
 * The pilot's own choices and SimBrief name, as the tablet app changes them while the mod runs: what changes at once,
 * what is kept in settings.json for the next start, and what the log says about it. No sim, no network.
 */
import { cleanSimbriefName } from '../simbrief.ts'
import { CHOICE_LABEL, KEPT, choiceWords, parseChoice, type Choices } from './choices.ts'
import { saveSetting } from './settingsfile.ts'
import type { Status } from './status.ts'

export interface Keeper {
  /**
   * One of the tablet's switches: it changes at once (`choices` and the status are updated), and the ones worth keeping
   * are kept for the next start. Null when it is not a choice the mod knows.
   */
  choose(name: string, wanted: string): Choices | null
  /**
   * The tablet's SimBrief box: the name (or Pilot ID) is kept in settings.json and used for the next look-up. An empty
   * text removes it. Says in words what happened and never gives the name back. Null when the text is not a name.
   */
  setSimbrief(text: string): { saved: boolean; words: string } | null
  /** The SimBrief name or Pilot ID in use now, if there is one. */
  simbrief(): string | undefined
  /** True once after the name was changed or removed: the plan found for the old one is not this pilot's. */
  simbriefChanged(): boolean
}

export interface KeeperOptions {
  /** What the pilot has chosen: changed in place, the rest of the mod reads it. */
  choices: Choices
  /** What the tablet reads: its options, drying clock and whether a SimBrief name is saved are kept up to date. */
  status: Status
  /** settings.json. */
  file: string
  say: (text: string) => void
  /** The SimBrief name or Pilot ID from settings.json (or typed on the command line), if there is one. */
  simbrief?: string
  /** Called with every name used since the start, whenever one comes in, so reports can be cleaned of all of them. */
  names?: (names: string[]) => void
}

export function createKeeper(o: KeeperOptions): Keeper {
  let simbrief = o.simbrief || undefined
  let changed = false
  const seen = new Set<string>(simbrief ? [simbrief] : [])
  o.status.simbriefSaved = simbrief !== undefined
  if (simbrief) o.names?.([...seen])

  return {
    choose(name, wanted) {
      const picked = parseChoice(name, wanted)
      if (!picked) return null
      if (o.choices[picked.name] === picked.value) return { ...o.choices }
      ;(o.choices as unknown as Record<string, string>)[picked.name] = picked.value
      const key = KEPT[picked.name]
      const kept = key ? saveSetting(o.file, key, picked.value) : null
      o.status.options = { ...o.choices }
      o.status.drying = o.choices.drying
      const lasting = !kept ? 'It lasts until the sim closes.' : kept.saved ? 'Kept for the next start.' : `Not kept for the next start: ${kept.why}.`
      o.say(`You set ${CHOICE_LABEL[picked.name]} to ${picked.value}. ${choiceWords(picked.name, picked.value)} ${lasting}`)
      return { ...o.status.options }
    },

    setSimbrief(text) {
      const name = cleanSimbriefName(text)
      if (name === null) return null
      if (name === (simbrief ?? '')) return { saved: true, words: name === '' ? 'There is no SimBrief name saved.' : 'That SimBrief name is already saved.' }
      const kept = saveSetting(o.file, 'simbrief', name)
      simbrief = name === '' ? undefined : name
      changed = true
      o.status.simbriefSaved = name !== ''
      if (name !== '') {
        // reports are cleaned of every name used since the start, this one too
        seen.add(name)
        o.names?.([...seen])
      }
      const words =
        name === ''
          ? `The SimBrief name is removed, so I will not look for a plan until you enter one again.${kept.saved ? '' : ` It is still in settings.json: ${kept.why}.`}`
          : `SimBrief name saved. I will look for your latest plan within a minute or two while you are parked. ${kept.saved ? 'Kept for the next start.' : `Not kept for the next start: ${kept.why}.`}`
      o.say(words)
      return { saved: kept.saved, words }
    },

    simbrief: () => simbrief,

    simbriefChanged() {
      const was = changed
      changed = false
      return was
    }
  }
}
