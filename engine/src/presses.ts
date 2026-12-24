import { createHash } from 'node:crypto'
import type { CountOptions } from './page-presses.ts'

/** What the user has answered about the presses in one tab. Keeps numbers and hashes and no text. */
export class Presses {
  readonly #denialMs: number
  /** The last press that the user allowed. */
  #last: { number: number; place: string; hasSent: boolean } | null = null
  #number = 0
  /** When each press that the user did not allow may be asked about again. */
  readonly #denied = new Map<string, number>()

  constructor(denialMs: number) {
    this.#denialMs = denialMs
  }

  /** For the page as it is at this address. */
  countOptions(url: string): CountOptions {
    const { number, place, hasSent } = this.#last ?? { number: null, place: '', hasSent: false }
    return { press: number, hasMoved: number !== null && place !== placeOf(url), hasSent }
  }

  /** A number for a press that is about to be done. */
  next(): number {
    return ++this.#number
  }

  /** The press is done now. */
  began(number: number, url: string): void {
    this.#last = { number, place: placeOf(url), hasSent: false }
  }

  /** The page has made a request that counts as sent. */
  noteSent(): void {
    if (this.#last) this.#last.hasSent = true
  }

  deny(key: string): void {
    this.#denied.set(key, performance.now() + this.#denialMs)
  }

  isDenied(key: string): boolean {
    for (const [one, end] of this.#denied) if (end <= performance.now()) this.#denied.delete(one)
    return this.#denied.has(key)
  }
}

/**
 * Whether a request of the page can have sent a text of the user. Scripts that count visits send beacons
 * and requests to other hosts all the time.
 */
export function countsAsSent(pageUrl: string, requestUrl: string, method: string, resourceType: string): boolean {
  if (method === 'GET' || resourceType === 'ping') return false
  const page = URL.parse(pageUrl)?.hostname.replace(/^www\./, '')
  const host = URL.parse(requestUrl)?.hostname
  return Boolean(page && host) && (host === page || Boolean(host?.endsWith(`.${page}`)))
}

export function pressKeyOf(parts: Array<string | number>): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

/** The path and the query. A page changes the rest of its address for many reasons. */
function placeOf(url: string): string {
  const { origin, pathname, search } = URL.parse(url) ?? { origin: '', pathname: url, search: '' }
  return origin + pathname + search
}
