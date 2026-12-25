import { createHash } from 'node:crypto'
import type { Frame } from 'patchright'
import type { CountOptions } from './page-presses.ts'
import type { CountedFields, FieldFacts } from './page-tools.ts'

/** What the engine wrote into a frame inside of the page. The page keeps it only as long as it has the frame. */
interface Written {
  /** Of the main document. */
  documentId: number | null
  /** The last press that the user allowed and whose question listed the fields. */
  press: number | null
  /** Those that counted at the last look, without their values. */
  fields: FieldFacts[]
  /** Another one for each text, because the text is not kept. */
  id: number
}

/** For a frame that went away before anybody could look at the field. */
const UNKNOWN_FIELD: FieldFacts = {
  name: '',
  names: '',
  id: '',
  label: '',
  type: '',
  autocomplete: '',
  wasPassword: false,
  isDotted: false,
  value: null,
  length: 0,
  hidden: false,
  disabled: false,
  byAgent: true,
}

/** What the user has answered about the presses in one tab and where the engine wrote. Keeps no text that was typed. */
export class Presses {
  readonly #denialMs: number
  /** The last press that the user allowed. */
  #last: { number: number; place: string; hasSent: boolean } | null = null
  #number = 0
  /** When each press that the user did not allow may be asked about again. */
  readonly #denied = new Map<string, number>()
  readonly #written = new Map<Frame, Written>()
  #texts = 0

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

  /** The press is done now. Its question listed fields in these frames and fields of frames that were gone. */
  began(number: number, url: string, listed: Iterable<Frame> = [], gone: Iterable<Frame> = []): void {
    this.#last = { number, place: placeOf(url), hasSent: false }
    for (const frame of listed) {
      const written = this.#written.get(frame)
      if (written) written.press = number
    }
    for (const frame of gone) this.#written.delete(frame)
  }

  /** The engine writes into this frame inside of the page now. */
  writes(frame: Frame, documentId: number | null): void {
    this.#written.set(frame, { documentId, press: null, fields: [UNKNOWN_FIELD], id: ++this.#texts })
  }

  /** The fields that count in this frame now. */
  looked(frame: Frame, fields: FieldFacts[]): void {
    const written = this.#written.get(frame)
    if (!written) return
    written.fields = fields.filter(({ byAgent }) => byAgent).map((field) => ({ ...field, value: null }))
  }

  /** Whether the page has removed a frame that the engine wrote into. */
  get hasGone(): boolean {
    return [...this.#written.keys()].some((frame) => frame.isDetached())
  }

  /** The fields that the engine wrote into and that went away with their frame while the main document stayed. */
  gone({ press, hasMoved, hasSent }: CountOptions, documentId: number | null): Map<Frame, CountedFields> {
    const found = new Map<Frame, CountedFields>()
    for (const [frame, written] of this.#written) {
      if (!frame.isDetached()) continue
      const isOtherPage = documentId !== null && written.documentId !== null && documentId !== written.documentId
      const isOver = written.press !== null && written.press === press && (hasMoved || hasSent)
      if (isOtherPage || isOver) this.#written.delete(frame)
      else if (written.fields.length > 0) found.set(frame, { fields: written.fields.map((field) => ({ ...field, gone: true as const })), more: 0, hash: written.id, letters: [] })
    }
    return found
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
