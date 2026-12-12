/** Shared shapes. Times are milliseconds since 1970 (UTC) inside the code and ISO text (2026-11-22T20:00:00Z) in anything printed or saved. */

export interface LatLon {
  lat: number
  lon: number
}

/** One airport the calculator can work for. */
export interface AirportRef extends LatLon {
  icao: string
  name?: string
  /** Height above sea level in metres, when known. */
  elevationM?: number
}

/**
 * One hour of weather at an airport.
 * `end` is when the hour ENDS: the record covers the hour before it (end - 1 h to end). That is how the weather
 * archives label rain and sunshine ("the hour up to 21:00"), and a METAR sent at 20:56 belongs to the hour ending 21:00.
 */
export interface HourRecord {
  end: number
  /** Rain that fell as liquid water during the hour, in mm. */
  rainMm: number
  /** Where the rain amount came from: the airport's gauge, what its reports describe, or the weather model. */
  rainSource: 'gauge' | 'reports' | 'model'
  tempC: number
  dewC: number
  /** Wind at 10 m, metres per second. */
  windMs: number
  /** Sunshine on a flat surface, W per m2 (average of the hour). */
  solarWm2: number
  /** Cloud cover 0 to 1. */
  cloud: number
  /** New snow in the hour, cm of snow. 0 when none or unknown. */
  snowCm: number
  /** Liquid water equivalent of new snow in the hour, mm (Open-Meteo snowCm / 0.7, or gauge mm). Optional in older fixtures. */
  snowWaterMm?: number
  /** Snow lying on the ground, cm, when the weather model says; null when unknown. */
  snowDepthCm: number | null
  /** Present-weather codes seen in the airport reports of this hour (for example "-RA BR"), empty when none. */
  wx: string
  /** True when temperature, dew point and wind come from an airport report (a METAR). */
  fromMetar: boolean
  /** True for hours after the real "now": these are forecast, not measured. */
  forecast: boolean
}

/** How wet the ground is, in the model's own terms. */
export interface GroundState {
  /** Share of the ground that is still wet, 0 to 1. */
  wet: number
  /** Depth of the thin water film on the wet ground, mm. */
  filmMm: number
  /** Depth of the water in the puddle pockets, mm. */
  puddleMm: number
  /** Depth of the big puddles in the ground's low spots, mm. Absent when the model has none (the default). */
  deepMm?: number
  /** Water stored in lying snow, mm. Absent when Real Snow is off. */
  snowMm?: number
  /** Water frozen on the pavement as ice, mm. Absent when Real Snow is off. */
  iceMm?: number
}

/** The ground at one moment, as the replay saw it. */
export interface GroundSample extends GroundState {
  t: number
  /** Share of the puddle pockets that still hold water, 0 to 1 (puddleMm divided by the pocket depth). */
  puddle: number
  /** Share of the big puddles' depth that is left, 0 to 1 (deepMm divided by the depth of the low spots). Absent when the model has none. */
  deep?: number
  /** How fast water leaves the wet ground just now, mm per hour. */
  evapMmH: number
  /** Rain falling just now, mm per hour. */
  rainMmH: number
  /** True when water is frozen (air <= 0 C with Real Snow off; pavement <= 0 C with Real Snow on). */
  frozen: boolean
  /** Pavement temperature when the heat-memory model is used, otherwise null. */
  pavementC: number | null
  /** Air temperature of the weather hour, C, when recorded. */
  airC?: number
  /** Melt water entering the ground from snow and ice just now, mm per hour. Absent when Real Snow is off. */
  meltMmH?: number
}
