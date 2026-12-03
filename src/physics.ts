/**
 * The weather physics behind the drying: how fast water leaves a wet pavement.
 * Pure functions, no clock, no network. Numbers are the ones from the first KSFO replays (tools/ksfo-week-run.mjs).
 */

export const SIGMA = 5.67e-8
/** Air density times its heat capacity, J per m3 per K. */
export const RHO_CP = 1206

/** The weather the drying needs, for one moment. */
export interface Weather {
  tempC: number
  dewC: number
  /** Wind at 10 m, m per s. */
  windMs: number
  /** Sunshine on a flat surface, W per m2. */
  solarWm2: number
  /** Cloud cover 0 to 1. */
  cloud: number
}

/** Saturation vapour pressure, kPa. */
export const satVapourKpa = (tC: number): number => 0.6108 * Math.exp((17.27 * tC) / (tC + 237.3))
/** How fast it grows with temperature, kPa per K. */
export const satSlopeKpaPerK = (tC: number): number => (4098 * satVapourKpa(tC)) / (tC + 237.3) ** 2
/** Heat needed to evaporate 1 kg of water, J. */
export const latentHeat = (tC: number): number => 2.501e6 - 2361 * tC

/** Air pressure at a height above sea level, kPa (standard atmosphere). */
export const pressureKpaAt = (elevationM: number): number => 101.3 * ((293 - 0.0065 * elevationM) / 293) ** 5.26
/** The psychrometric constant, kPa per K. 0.066 is the value the first replays used (about 170 m up). */
export const psychrometric = (pressureKpa: number): number => 0.000665 * pressureKpa

/** Heat the ground loses to the sky by long-wave radiation, W per m2 (clear sky more, cloud less). */
export function netLongwaveLoss(tempC: number, dewC: number, cloud: number): number {
  const ea = satVapourKpa(dewC)
  const tK = tempC + 273.15
  return SIGMA * tK ** 4 * (0.34 - 0.14 * Math.sqrt(ea)) * (1 - 0.75 * cloud ** 3.4)
}

/** Resistance of the air to carrying water vapour away, s per m. 10 m wind is brought down to 2 m over rough pavement (z0 = 5 mm). */
export function aerodynamicResistance(windMs10: number): number {
  const u2 = Math.max(0.788 * windMs10, 0.5)
  return Math.log(2 / 0.005) ** 2 / (0.41 ** 2 * u2)
}

/** How the pavement's heat storage is treated when the stored heat is a fixed share of the net radiation. */
export interface FixedHeat {
  /** Share of the net radiation the pavement soaks up by day. */
  storageDay: number
  /** Share of the night-time loss the pavement gives back. */
  storageNight: number
  /** Extra drying in strong sun from hotter pavement, as a share (0.28 = up to 28 percent more). */
  boost: number
}

/**
 * Penman-Monteith drying rate for a wet surface (surface resistance 0), mm of water per hour.
 * The pavement takes `storage` of the net radiation away from the water (G), which is the "fixed share" way of
 * treating heat storage. Zero when the air is at or below freezing.
 */
export function penmanMonteithMmH(w: Weather, albedo: number, heat: FixedHeat, gamma: number): number {
  if (w.tempC <= 0) return 0
  const ea = satVapourKpa(w.dewC)
  const rn = (1 - albedo) * w.solarWm2 - netLongwaveLoss(w.tempC, w.dewC, w.cloud)
  const g = rn >= 0 ? heat.storageDay * rn : heat.storageNight * rn
  const ra = aerodynamicResistance(w.windMs)
  const vpd = Math.max(0, satVapourKpa(w.tempC) - ea)
  const delta = satSlopeKpaPerK(w.tempC)
  const lE = (delta * (rn - g) + (RHO_CP * vpd) / ra) / (delta + gamma)
  return (Math.max(0, lE) / latentHeat(w.tempC)) * 3600 * (1 + heat.boost * Math.min(1, w.solarWm2 / 800))
}

/**
 * Sunshine on a flat surface for the hour ending at `endMs`, W per m2, worked out from the sun's height alone
 * (Haurwitz clear sky) and thinned by cloud (Kasten-Czeplak). Only a fallback for when the weather model is out of reach.
 */
export function solarFallbackWm2(lat: number, lon: number, endMs: number, cloud: number): number {
  const rad = Math.PI / 180
  const mid = new Date(endMs - 1_800_000)
  const startOfYear = Date.UTC(mid.getUTCFullYear(), 0, 0)
  const doy = Math.floor((mid.getTime() - startOfYear) / 86_400_000)
  const decl = 23.45 * rad * Math.sin(((2 * Math.PI) / 365) * (284 + doy))
  const b = ((2 * Math.PI) / 364) * (doy - 81)
  const equationOfTimeMin = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b)
  const utcHours = mid.getUTCHours() + mid.getUTCMinutes() / 60
  const solarTime = utcHours + lon / 15 + equationOfTimeMin / 60
  const hourAngle = 15 * rad * (solarTime - 12)
  const cosZ = Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(hourAngle)
  if (cosZ <= 0.01) return 0
  const clear = 1098 * cosZ * Math.exp(-0.059 / cosZ)
  return clear * (1 - 0.75 * cloud ** 3.4)
}

/**
 * The heat-memory way: the pavement has real heat capacity, so its own temperature is remembered from hour to hour.
 * It warms in the sun, cools at night and cools fast while wet. One energy balance (sun in, sky and air out,
 * evaporation out) moves the pavement temperature; the drying rate follows from that temperature.
 * After a hot dry spell a shower dries fast; after a cloudy wet week it dries slowly, from the same mechanism.
 *
 * `tsC` is the pavement temperature at the start, `wetShare` the share of the surface that is wet (it carries the
 * evaporation heat sink). Returns the temperature after `dtSeconds` and the drying rate of a wet patch, mm per hour.
 */
export function slabStep(
  tsC: number,
  w: Weather,
  wetShare: number,
  dtSeconds: number,
  albedo: number,
  capacityJPerM2K: number,
  gamma: number
): { tsC: number; evapMmH: number } {
  const frozen = w.tempC <= 0
  const ra = aerodynamicResistance(w.windMs)
  const hc = RHO_CP / ra
  const hr = 4 * 0.95 * SIGMA * (w.tempC + 273.15) ** 3
  const ea = satVapourKpa(w.dewC)
  const rn0 = (1 - albedo) * w.solarWm2 - netLongwaveLoss(w.tempC, w.dewC, w.cloud)
  const k = RHO_CP / (gamma * ra)
  const le = (t: number): number => (frozen ? 0 : Math.max(0, k * (satVapourKpa(t) - ea)))
  const dle = (t: number): number => (frozen || satVapourKpa(t) <= ea ? 0 : k * satSlopeKpaPerK(t))
  const f = rn0 - (hc + hr) * (tsC - w.tempC) - wetShare * le(tsC)
  const fp = -(hc + hr) - wetShare * dle(tsC)
  // one step of implicit Euler: stable however stiff the evaporation term gets
  const next = Math.min(w.tempC + 45, Math.max(w.tempC - 15, tsC + (dtSeconds * f) / (capacityJPerM2K - dtSeconds * fp)))
  return { tsC: next, evapMmH: (le(next) / latentHeat(next)) * 3600 }
}
