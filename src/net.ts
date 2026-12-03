/**
 * The one place that talks to the web: asks for an address and returns the text.
 * It is polite to the weather archive (which allows about one request every couple of seconds) and sends no personal
 * detail: the only things that leave the PC are an airport code or its latitude and longitude, and a generic client name.
 */

import type { FetchText } from './history.ts'

export const USER_AGENT = 'evaporate-calculator/0.1 (flight simulator ground wetness; no personal data)'

export interface NetOptions {
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Called with a plain-words line when it has to wait or try again. */
  say?: (text: string) => void
  /** Smallest gap between two requests to the same site, ms. */
  gapMs?: (host: string) => number
  /** How many times to try again when the site says "slow down". */
  retries?: number
  /** How long to wait for one answer from a site, ms. */
  timeoutMs?: (host: string) => number
}

const defaultGap = (host: string): number => (host.endsWith('iastate.edu') ? 2500 : host.endsWith('aviationweather.gov') ? 700 : 0)
/** The weather model is only an extra, so it is not waited for long; the report services get longer. */
const defaultTimeout = (host: string): number => (host.endsWith('open-meteo.com') ? 12_000 : host.endsWith('aviationweather.gov') ? 15_000 : 30_000)

export function createFetchText(o: NetOptions = {}): FetchText {
  const doFetch = o.fetchImpl ?? fetch
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = o.now ?? Date.now
  const gap = o.gapMs ?? defaultGap
  const retries = o.retries ?? 3
  const timeout = o.timeoutMs ?? defaultTimeout
  const lastCall = new Map<string, number>()
  return async (url: string): Promise<string> => {
    const host = new URL(url).host
    for (let attempt = 0; ; attempt++) {
      const wait = (lastCall.get(host) ?? -Infinity) + gap(host) - now()
      if (wait > 0) await sleep(wait)
      lastCall.set(host, now())
      let res: Response
      try {
        res = await doFetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(timeout(host)) })
      } catch (e) {
        throw new Error(`Could not reach ${host}: ${(e as Error).message}`)
      }
      if ((res.status === 429 || res.status === 503) && attempt < retries) {
        o.say?.(`${host} asked me to slow down; waiting a few seconds and trying again.`)
        await sleep(4000 * (attempt + 1))
        continue
      }
      if (!res.ok) throw new Error(`${host} answered with an error (${res.status}).`)
      return res.text()
    }
  }
}
