/**
 * What the pilot can choose in the tablet app. Only the values and the words: the mod, the tablet and the tests all use
 * the same ones. No sim, no network.
 */

import type { SnowPatches } from '../snow.ts'

export type { SnowPatches }

/** How the whole ground looks while big puddles stand in the low spots (the sim has one wetness number for the airport). */
export type PuddleLook = 'off' | 'damp' | 'wet'
/** How fast the weather dries the ground: about half, as the weather says, about double. */
export type DryingSpeed = 'slower' | 'normal' | 'faster'
/** A look the whole ground can be held at, whatever the weather says. */
export type HeldLook = 'dry' | 'damp' | 'wet' | 'soaked'
export type GroundLook = 'auto' | HeldLook
/** What the ground is set for: the real time now, or the date and time the sim shows. */
export type GroundFor = 'real' | 'sim'

export interface Choices {
  /**
   * What the ground is set for. 'sim' (the default since 2.1.1): the real weather recorded for the date and time the sim
   * shows, so a sim set to an earlier day gets the ground of that day (see groundMoment in controller.ts).
   * 'real' (the default until 2.1.0): the real weather of the real time now, whatever date the sim shows.
   */
  groundFor: GroundFor
  /** The clock the ground dries by after it is set from real life: the time passing in the sim, or the real time. Not used while the ground is set for the sim's date. */
  drying: 'sim' | 'real'
  puddles: PuddleLook
  speed: DryingSpeed
  /** Off: nothing is changed and the sim has its own ground back. */
  power: 'on' | 'off'
  /** Auto follows the weather; the others hold the whole ground at that look. */
  look: GroundLook
  /** Real Snow: snow/ice stores, pavement-temperature melt & freezing, and snowfall hold. Off = 1.2.4 + snow-as-rain fix. */
  realSnow: 'on' | 'off'
  /** How wet snowy ground looks while snow lies: Fewer (nudge down), Normal (model), More (nudge up or lift dry snow to 3.3). */
  snowPatches: SnowPatches
}

/** Every value each choice knows. */
export const CHOICE_VALUES: { [K in keyof Choices]: readonly Choices[K][] } = {
  groundFor: ['real', 'sim'],
  drying: ['sim', 'real'],
  puddles: ['off', 'damp', 'wet'],
  speed: ['slower', 'normal', 'faster'],
  power: ['on', 'off'],
  look: ['auto', 'dry', 'damp', 'wet', 'soaked'],
  realSnow: ['on', 'off'],
  snowPatches: ['fewer', 'normal', 'more']
}

export const DEFAULT_CHOICES: Choices = {
  groundFor: 'sim',
  drying: 'sim',
  puddles: 'damp',
  speed: 'normal',
  power: 'on',
  look: 'auto',
  realSnow: 'on',
  snowPatches: 'more'
}

/** What each speed does to the weather's drying. */
export const SPEED_FACTOR: Record<DryingSpeed, number> = { slower: 0.5, normal: 1, faster: 2 }

/** The ground model's two drying numbers for a speed: the weather's drying times the factor, and the big puddles' limit with it. */
export const speedParams = (speed: DryingSpeed, deepMaxMmH = 1): { dryingScale: number; deepMaxMmH: number } => ({
  dryingScale: SPEED_FACTOR[speed],
  deepMaxMmH: deepMaxMmH * SPEED_FACTOR[speed]
})

/**
 * The choices kept in settings.json between starts, with the name each has there. The others last until the sim closes:
 * a forgotten pause or held look must not spoil the next flight.
 */
export const KEPT: Partial<Record<keyof Choices, string>> = {
  groundFor: 'groundFor',
  drying: 'dryingClock',
  puddles: 'puddleLook',
  speed: 'dryingSpeed',
  realSnow: 'realSnow',
  snowPatches: 'snowPatches'
}

/** A choice by name and value, or null when it is not one the mod knows. */
export function parseChoice(name: string, value: string): { name: keyof Choices; value: string } | null {
  if (!Object.hasOwn(CHOICE_VALUES, name)) return null
  const allowed: readonly string[] = CHOICE_VALUES[name as keyof Choices]
  return allowed.includes(value) ? { name: name as keyof Choices, value } : null
}

/** The choices kept in settings.json. Anything missing, or not a value the choice knows, stays at its default (the sim's date, sim time drying, damp, normal, Real Snow on, More wet patches). */
export function choicesFromSettings(settings: Record<string, unknown>): Choices {
  const choices: Choices = { ...DEFAULT_CHOICES }
  for (const [name, key] of Object.entries(KEPT) as [keyof Choices, string][]) {
    const value = settings[key]
    if (typeof value === 'string' && parseChoice(name, value)) (choices as unknown as Record<string, string>)[name] = value
  }
  return choices
}

/** The names of the choices in plain words, for the log. */
export const CHOICE_LABEL: Record<keyof Choices, string> = {
  groundFor: 'what the ground is set for',
  drying: 'the drying clock',
  puddles: 'the big-puddle look',
  speed: 'the drying speed',
  power: 'Evaporate',
  look: 'the ground look',
  realSnow: 'Real Snow',
  snowPatches: 'wet patches on snow'
}

/** What a choice does, in plain words, for the log and the tablet. */
export function choiceWords(name: keyof Choices, value: string): string {
  switch (name) {
    case 'groundFor':
      return value === 'sim'
        ? 'The ground is now set for the date and time your sim shows, from the real weather recorded then. "Dries by" no longer matters: it follows your sim\'s clock.'
        : 'The ground is now set for the real time, whatever date and time your sim shows.'
    case 'drying':
      return value === 'real' ? 'The ground now dries by the real clock (the real time and weather).' : 'The ground now dries by the sim clock (time passing in your sim, by the weather of its time of day).'
    case 'puddles':
      return value === 'off' ? 'Big puddles no longer hold the ground up: it dries as soon as the pavement does.' : value === 'wet' ? 'While big puddles stand, the whole ground now looks wet.' : 'While big puddles stand, the whole ground now looks damp.'
    case 'speed':
      return value === 'slower' ? 'The ground now dries at about half speed.' : value === 'faster' ? 'The ground now dries at about double speed.' : "The ground now dries at the weather's own speed."
    case 'power':
      return value === 'off' ? 'Paused: the sim has its own ground back.' : 'Evaporate is on again.'
    case 'look':
      return value === 'auto' ? 'The ground follows the weather again.' : `The whole ground is held at ${value} until you pick Auto.`
    case 'realSnow':
      return value === 'off'
        ? 'Real Snow is off: snow is handled like Evaporate 1.2.4 (without freezing or melting snow).'
        : 'Real Snow is on: frozen snow stays dry so it shows, and melting snow wets the ground.'
    case 'snowPatches':
      return value === 'fewer'
        ? 'Snowy ground now leans drier with fewer wet patches.'
        : value === 'more'
          ? 'Snowy ground now shows more wet patches (including light damp patches on frozen snow).'
          : 'Snowy ground now uses the normal wetness from the weather model.'
  }
}
