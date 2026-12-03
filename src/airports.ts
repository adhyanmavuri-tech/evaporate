/**
 * The airports the calculator knows by code. The list is data/airports.json, built from the public-domain OurAirports
 * data (copied from the A330 project). An airport that is not in it can still be used: give its position.
 */

import fs from 'node:fs'
import { distanceKm } from './geo.ts'
import type { AirportRef, LatLon } from './types.ts'

/** One airport as stored in data/airports.json: code, name, latitude, longitude, height in feet. */
export type AirportRow = [icao: string, name: string, lat: number, lon: number, elevFt: number]

const isRow = (r: unknown): r is AirportRow =>
  Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'string' && Number.isFinite(r[2]) && Number.isFinite(r[3]) && Number.isFinite(r[4])

/** The airports in a parsed airports.json. A row that is not an airport is skipped; a file that is not a list is refused. */
export function parseAirportFile(raw: unknown): AirportRef[] {
  const rows = (raw as { airports?: unknown } | null)?.airports
  if (!Array.isArray(rows)) throw new Error('The airport list has no "airports" list in it.')
  return rows.filter(isRow).map(([icao, name, lat, lon, elevFt]) => ({ icao, name, lat, lon, elevationM: Math.round(elevFt * 0.3048) }))
}

export function loadAirportFile(file: string): AirportRef[] {
  return parseAirportFile(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')))
}

export class AirportIndex {
  readonly size: number
  private readonly byIcao = new Map<string, AirportRef>()
  private readonly list: AirportRef[]

  constructor(airports: AirportRef[]) {
    this.list = airports
    this.size = airports.length
    for (const a of airports) this.byIcao.set(a.icao.toUpperCase(), a)
  }

  find(icao: string): AirportRef | undefined {
    return this.byIcao.get(icao.trim().toUpperCase())
  }

  /** The closest airport to a position, with its distance in km, or null when none is within `maxKm`. */
  nearest(p: LatLon, maxKm = 50): { airport: AirportRef; km: number } | null {
    let best: { airport: AirportRef; km: number } | null = null
    for (const a of this.list) {
      if (Math.abs(a.lat - p.lat) > 2) continue
      const km = distanceKm(p, a)
      if (km <= maxKm && (best === null || km < best.km)) best = { airport: a, km }
    }
    return best
  }
}
