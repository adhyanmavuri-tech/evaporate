/**
 * Reads the sim (it asks the sim to report values) and sends it nothing. It uses the node-simconnect library (a
 * dependency in package.json: npm install); set EVAPORATE_SIMCONNECT to point somewhere else.
 */
import { createRequire } from 'node:module'
import type { Reading } from './controller.ts'

const require = createRequire(import.meta.url)
const LIBRARY = process.env.EVAPORATE_SIMCONNECT ?? 'node-simconnect'

export interface SimLink {
  /** The latest reading, or null until the first full one arrives. */
  latest(): Reading | null
  close(): void
  /** Resolves when the sim closes the connection. */
  readonly closed: Promise<string>
}

const VARS = [
  ['SIM ON GROUND', 'bool', 'ground'],
  ['GROUND VELOCITY', 'knots', 'gs'],
  ['ENG COMBUSTION:1', 'bool', 'eng1'],
  ['PLANE LATITUDE', 'degrees', 'lat'],
  ['PLANE LONGITUDE', 'degrees', 'lon'],
  ['SURFACE CONDITION', 'enum', 'cond'],
  ['AMBIENT PRECIP STATE', 'mask', 'pstate'],
  ['AMBIENT PRECIP RATE', 'millimeters of water', 'rate'],
  ['AMBIENT TEMPERATURE', 'celsius', 'temp'],
  ['SEA LEVEL PRESSURE', 'millibars', 'slp'],
  ['AMBIENT VISIBILITY', 'meters', 'vis'],
  ['ZULU YEAR', 'number', 'zy'],
  ['ZULU MONTH OF YEAR', 'number', 'zm'],
  ['ZULU DAY OF MONTH', 'number', 'zd'],
  ['ZULU TIME', 'seconds', 'zt'],
  ['PLANE ALT ABOVE GROUND', 'feet', 'agl'],
  ['SURFACE TYPE', 'enum', 'surface'],
  ['ENG COMBUSTION:2', 'bool', 'eng2'],
  ['TURB ENG N1:1', 'percent', 'n11'],
  ['TURB ENG N1:2', 'percent', 'n12'],
  // for aircraft with three or four engines; asked for after the others, and not waited for
  ['ENG COMBUSTION:3', 'bool', 'eng3'],
  ['ENG COMBUSTION:4', 'bool', 'eng4'],
  ['TURB ENG N1:3', 'percent', 'n13'],
  ['TURB ENG N1:4', 'percent', 'n14'],
  ['TURB ENG JET THRUST:1', 'pounds', 'thrust1'],
  ['TURB ENG JET THRUST:2', 'pounds', 'thrust2'],
  ['TURB ENG JET THRUST:3', 'pounds', 'thrust3'],
  ['TURB ENG JET THRUST:4', 'pounds', 'thrust4']
] as const
/** A reading is complete once these have arrived (everything up to the second engine's fan). */
const NEEDED = VARS.findIndex((v) => v[2] === 'n12') + 1
/** Names of the aircraft you are in, sent again only when they change. Their request numbers start after the others. */
const NAMES = ['ATC TYPE', 'ATC MODEL', 'TITLE']
const NAMES_FROM = 101

export async function connectSim(): Promise<SimLink> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sc: any = require(LIBRARY)
  const { open, Protocol, SimConnectConstants, SimConnectDataType, SimConnectPeriod } = sc
  const APP = 'Evaporate'
  // MSFS 2024's own version of the connection. When the sim is not ready yet this fails, and the caller tries again.
  const connection = await open(APP, Protocol.SunRise)
  const handle = connection.handle
  const values = new Map<string, number>()
  const names: string[] = []
  handle.on('simObjectData', (d: { requestID: number; data: { readFloat64(): number; readString256(): string } }) => {
    if (d.requestID >= NAMES_FROM) {
      names[d.requestID - NAMES_FROM] = d.data.readString256()
      return
    }
    const v = VARS[d.requestID - 1]
    if (v) values.set(v[2], d.data.readFloat64())
  })
  VARS.forEach(([name, unit], i) => {
    handle.addToDataDefinition(i + 1, name, unit, SimConnectDataType.FLOAT64)
    handle.requestDataOnSimObject(i + 1, i + 1, SimConnectConstants.OBJECT_ID_USER, SimConnectPeriod.SECOND)
  })
  NAMES.forEach((name, i) => {
    handle.addToDataDefinition(NAMES_FROM + i, name, null, SimConnectDataType.STRING256)
    // 1 = only when it changes
    handle.requestDataOnSimObject(NAMES_FROM + i, NAMES_FROM + i, SimConnectConstants.OBJECT_ID_USER, SimConnectPeriod.SECOND, 1)
  })
  const closed = new Promise<string>((resolve) => {
    handle.on('quit', () => resolve('the sim closed'))
    handle.on('close', () => resolve('the connection closed'))
    handle.on('error', (e: Error) => resolve(`connection error: ${e.message}`))
  })
  return {
    closed,
    latest() {
      if (VARS.slice(0, NEEDED).some((x) => !values.has(x[2]))) return null
      const v = (k: string): number => values.get(k) ?? 0
      // reverse thrust counts too: it throws water forward
      const thrusts = ['thrust1', 'thrust2', 'thrust3', 'thrust4'].filter((k) => values.has(k)).map((k) => Math.abs(v(k)))
      const day = Date.UTC(v('zy'), v('zm') - 1, v('zd'))
      return {
        simMs: day + Math.round(v('zt') * 1000),
        onGround: v('ground') > 0.5,
        groundKt: v('gs'),
        engineOn: v('eng1') > 0.5,
        otherEnginesOn: v('eng2') > 0.5 || v('eng3') > 0.5 || v('eng4') > 0.5,
        n1: Math.max(v('n11'), v('n12'), v('n13'), v('n14')),
        thrustLbf: thrusts.length > 0 ? Math.max(...thrusts) : undefined,
        aircraft: names.filter(Boolean).join(' | ') || undefined,
        lat: v('lat'),
        lon: v('lon'),
        aglFt: v('agl'),
        surfaceType: Math.round(v('surface')),
        condition: Math.round(v('cond')),
        precipState: Math.round(v('pstate')),
        rateMmH: v('rate'),
        tempC: v('temp'),
        seaLevelMb: v('slp'),
        visibilityM: v('vis')
      }
    },
    close() {
      try {
        handle.close()
      } catch {
        // already closed
      }
    }
  }
}
