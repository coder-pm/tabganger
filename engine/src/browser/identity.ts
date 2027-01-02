import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserContext, Page } from 'patchright'
import { log } from '../log.ts'

interface Brand {
  brand: string
  version: string
}

/** What a browser says about itself to pages, as `Emulation.setUserAgentOverride` takes it. */
export interface Identity {
  userAgent: string
  userAgentMetadata: {
    brands: Brand[]
    fullVersionList: Brand[]
    fullVersion: string
    platform: string
    platformVersion: string
    architecture: string
    model: string
    mobile: boolean
    bitness: string
    wow64: boolean
    formFactors: string[]
  }
}

/** The class behind every connection of the library to a part of the browser. */
interface SessionPrototype {
  send: (this: unknown, ...args: unknown[]) => unknown
}

const OVERRIDE = 'Emulation.setUserAgentOverride'

const HINTS = ['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64', 'formFactors']

/**
 * What the same browser says with a window, made from what it says without one. `hints` is the answer of
 * `getHighEntropyValues`. Null when a value is missing: a made up one would not fit the browser.
 */
export function windowIdentity(userAgent: unknown, hints: unknown): Identity | null {
  if (typeof userAgent !== 'string' || userAgent === '' || typeof hints !== 'object' || hints === null) return null
  const { brands, fullVersionList, uaFullVersion, platform, platformVersion, architecture, model, mobile, bitness, wow64, formFactors } = hints as Record<string, unknown>
  if (!isListOf(brands, isBrand) || !isListOf(fullVersionList, isBrand) || !isListOf(formFactors, isText)) return null
  if (!isText(uaFullVersion) || !isText(platform) || !isText(platformVersion) || !isText(architecture)) return null
  if (!isText(model) || !isText(bitness) || typeof mobile !== 'boolean' || typeof wow64 !== 'boolean') return null
  return {
    userAgent: userAgent.replace('HeadlessChrome/', 'Chrome/'),
    userAgentMetadata: { brands, fullVersionList, fullVersion: uaFullVersion, platform, platformVersion, architecture, model, mobile, bitness, wow64, formFactors },
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
}

function isBrand(value: unknown): value is Brand {
  if (typeof value !== 'object' || value === null) return false
  const { brand, version } = value as Record<string, unknown>
  return isText(brand) && isText(version)
}

function isListOf<T>(value: unknown, isOne: (one: unknown) => one is T): value is T[] {
  return Array.isArray(value) && value.every(isOne)
}

/** Asks a browser that runs without a window. The folder is for the page that it opens. */
export async function readIdentity(context: BrowserContext, folder: string): Promise<Identity | null> {
  // The browser tells the hints only to a page from a safe address, which about:blank is not.
  const file = join(folder, 'empty.html')
  await writeFile(file, '')
  const page = context.pages()[0] ?? (await context.newPage())
  await page.goto(pathToFileURL(file).href)
  const { userAgent, hints } = await page.evaluate(async (names) => {
    const { navigator } = globalThis as unknown as {
      navigator: { userAgent: string; userAgentData?: { getHighEntropyValues(names: string[]): Promise<object> } }
    }
    return { userAgent: navigator.userAgent, hints: (await navigator.userAgentData?.getHighEntropyValues(names)) ?? null }
  }, HINTS)
  return windowIdentity(userAgent, hints)
}

const identities = new Map<unknown, Identity>()
/** The identity of one browser, by the library's connection to it. Two browsers can have the same user agent. */
const bound = new WeakMap<object, Identity>()
const changed = new WeakSet<SessionPrototype>()
let hasWarned = false
let sent = 0

/** From now on the library's messages with the user agent of this identity carry its detailed hints. */
export function registerIdentity(identity: Identity): void {
  identities.set(identity.userAgent, identity)
}

/**
 * From now on the messages to the browser of this page carry the hints of this identity, whatever another browser with
 * the same user agent says. Returns false and changes nothing when the library is not as expected. Never throws.
 */
export function bindIdentity(page: Page, identity: Identity): boolean {
  const connection = findSession(page)?.connection
  if (typeof connection !== 'object' || connection === null) return false
  bound.set(connection, identity)
  return true
}

/**
 * Sends the page its user agent once more, for a page that got its first one before `bindIdentity`. It goes over the
 * library's own session: what another session sets is gone when that session is detached. Returns whether it was
 * sent. Never throws.
 */
export async function sendUserAgentAgain(page: Page, userAgent: string): Promise<boolean> {
  try {
    const session = findSession(page)
    if (!session) return false
    await session.client.send(OVERRIDE, { userAgent })
    return true
  } catch {
    return false
  }
}

/**
 * How often the library has sent a user agent since `sendReadHints` changed it. For tests. The message without one,
 * which every service worker gets, changes nothing in the browser and does not count.
 */
export function sentUserAgents(): number {
  return sent
}

/**
 * With the option `userAgent` the library tells every page, frame and worker its user agent while the browser
 * still holds it, which no public call can do. But it makes up the detailed hints from the string. This puts the
 * ones that were read into that message. Private names of the library are touched only here, in
 * `frame-sessions.ts`, in `frame-objects.ts`, in `late-objects.ts`, in `quiet-start.ts` and in
 * `replaced-documents.ts`. One more of them here is `_connection` of a session, which is one object for each browser.
 *
 * One request is earlier than that message: the first one of a tab that is opened without an opener. It carries
 * empty detailed hints when the site has asked for them.
 *
 * Changes the library once for all sessions of the process. Returns whether it is changed. Never throws: with a
 * library of another shape it changes nothing and warns once.
 */
export function sendReadHints(page: Page): boolean {
  const prototype = findSession(page)?.prototype
  if (!prototype) {
    if (!hasWarned) log.warn('the browser library is not as expected, pages see the user agent of a window and empty detailed hints')
    hasWarned = true
    return false
  }
  if (changed.has(prototype)) return true
  const send = prototype.send
  prototype.send = function (...args) {
    const [method, params, ...rest] = args
    if (method !== OVERRIDE) return send.apply(this, args)
    const userAgent = field(params, 'userAgent')
    if (userAgent) sent++
    const own = bound.get(field(this, '_connection') as object)
    const identity = own?.userAgent === userAgent ? own : identities.get(userAgent)
    if (!identity) return send.apply(this, args)
    return send.call(this, method, { ...(params as object), userAgentMetadata: identity.userAgentMetadata }, ...rest)
  }
  changed.add(prototype)
  return true
}

interface FoundSession {
  /** The library's own session of the page. */
  client: SessionPrototype
  prototype: SessionPrototype
  /** The library's connection to the browser of the page. */
  connection: unknown
}

/** Null when anything on the way is not as expected. */
function findSession(page: Page): FoundSession | null {
  try {
    const connection = field(page, '_connection') as { toImpl?: unknown } | undefined
    if (typeof connection?.toImpl !== 'function') return null
    const delegate = field((connection as { toImpl(page: Page): unknown }).toImpl(page), 'delegate')
    const client = field(field(delegate, '_mainFrameSession'), '_client')
    const prototype: unknown = Object.getPrototypeOf(client)
    const send = field(prototype, 'send')
    // A session with a `send` of its own would not use the new one.
    if (typeof send !== 'function' || field(client, 'send') !== send) return null
    return { client: client as SessionPrototype, prototype: prototype as SessionPrototype, connection: field(client, '_connection') }
  } catch {
    return null
  }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}
