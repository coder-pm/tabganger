import { isIP } from 'node:net'
import { ApiError } from './api/errors.ts'
import { cut } from './cut.ts'

const MAX_URL_LENGTH = 8_000
/** An address in a question or in the activity log is cut after this many characters. */
const MAX_SHOWN_ADDRESS = 2_000
const MAX_SHOWN_SCHEME = 50
/** "https://", a host of 253 characters with a dot behind it and a port. No longer host can be reached. */
const MAX_ORIGIN = 268

/** Under these each name of three parts is a site of its own. The full list is much longer. These are the common ones. */
const TWO_PART_ENDINGS = new Set([
  ...['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp'],
  ...['co.kr', 'co.in', 'co.za', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.hk', 'com.sg', 'com.tw'],
])
/** What many countries put between a name and their two letters, as in "co.il" and "go.th". */
const COUNTRY_KINDS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'nom', 'or', 'org'])

const SIGN_IN_WORDS = new Set(['login', 'log-in', 'log_in', 'signin', 'sign-in', 'sign_in', 'sso', 'auth', 'authenticate'])
/** How the name of a host begins when it signs people in. A visit that began on such a host was not sent to one. */
const SIGN_IN_HOST = /^(accounts|login|signin|auth|sso)\./
/** More of them. Only for what stands in front of the name of a site: auth0.com is a site and auth0.example.com signs people in. */
const SIGN_IN_FRONT = /^(www\.)?(accounts|login\d*|signin|auth\d*|sso|idp)\./
/** More of them. Only for the same path on another host: "id." is also a language and "account." a page of a shop. */
const IDENTITY_HOST = /^(www\.)?(accounts?|login\d*|signin|auth\d*|sso|id|idp|identity)\./
/** The file that a site shows for a folder. */
const INDEX_FILE = /^index(\.[a-z0-9]+)?$/i

/** Checks a URL an agent wants to open and returns it in the form the browser gets. */
export function parseWebUrl(input: string): string {
  if (input.length > MAX_URL_LENGTH) {
    throw new ApiError('bad_request', `The URL is too long. Use ${MAX_URL_LENGTH} characters or fewer.`)
  }
  const url = URL.parse(input)
  if (!url) throw new ApiError('bad_request', 'The URL is not valid. Send a full address that starts with http or https.')
  if (!isWeb(url)) {
    throw new ApiError('bad_request', 'Only http and https addresses can be opened. Send one of those.')
  }
  if (url.username !== '' || url.password !== '') {
    throw new ApiError('bad_request', 'The URL has a user name or a password in it. Remove it and try again.')
  }
  return url.href
}

/**
 * Whether a site answered a visit by sending the tab to a page to sign in. A rule of thumb. A visit
 * to a page that is itself a sign-in page is what the agent asked for. Its path ends in a sign-in
 * word: /login is such a page and /auth/settings is not. A sign-in word that the visit had at the same place
 * of its path was asked for too and does not count, as long as the tab stays on its host and does not end up on
 * a path that ends in such a word. The same path under another host name of the site is the page that was asked
 * for, and so is a folder in place of its index file. Both hold only when the query has no new field. The first
 * does not hold when the visit has moved to a host whose name in front of the name of the site says that it signs
 * people in or begins with "id.", "identity." or "account.". From a host below the one that was reached it holds
 * all the same, unless the visit was sent to a host that begins with one of the first five names.
 */
export function sentToSignIn(requested: string, final: string): boolean {
  const from = new URL(requested)
  const to = URL.parse(final)
  if (!to || place(from) === place(to)) return false
  const asked = segments(from)
  if (isSignInWord(asked.at(-1))) return false
  const reached = segments(to)
  // "id." is also a language and "account." a page of a shop. A visit that began below such a host, such as on
  // "m.id.example.com" before "id.example.com", has not moved to a host that signs people in. One that began below
  // "login.example.com" has, unless it began on a host that signs people in itself. A site that is itself named
  // "login.gov" has nothing in front of its name, so every host below it is a host of that site.
  const isBelow = `.${hostNameOf(from)}`.endsWith(`.${hostNameOf(to)}`)
  const isSentUp = hostNameOf(from) !== hostNameOf(to) && SIGN_IN_HOST.test(`${hostNameOf(to)}.`) && !SIGN_IN_HOST.test(from.hostname)
  // A visit that stays on its host, behind "www." or on another port, was not sent to a host that signs people in.
  const isSignInHost = hostNameOf(from) !== hostNameOf(to) && (SIGN_IN_HOST.test(to.hostname) || SIGN_IN_FRONT.test(frontOf(to)))
  const isOtherHost = IDENTITY_HOST.test(frontOf(to)) && (!isBelow || isSentUp)
  const isMoved = nameOfSite(from) === nameOfSite(to) && !isOtherHost && isSame(asked, reached)
  const isFolder = hostOf(from) === hostOf(to) && INDEX_FILE.test(asked.at(-1) ?? '') && isSame(asked.slice(0, -1), reached)
  if (hasQueryOf(from, to) && (isMoved || isFolder)) return false
  const isAsked = (segment: string, n: number): boolean => hostOf(from) === hostOf(to) && !isSignInWord(reached.at(-1)) && segment.toLowerCase() === asked[n]?.toLowerCase()
  const isSent = reached.some((segment, n) => isSignInWord(segment) && !isAsked(segment, n))
  return isSent || (isSignInHost && !SIGN_IN_HOST.test(from.hostname))
}

/** The address without what sites change in every redirect: scheme, "www." and a last slash. */
function place(url: URL): string {
  return hostOf(url) + url.pathname.replace(/\/$/, '') + url.search + url.hash
}

function hostOf(url: URL): string {
  return url.host.replace(/^www\./, '')
}

/** The host without its port, "www." and a last dot. */
function hostNameOf(url: URL): string {
  return url.hostname.replace(/\.$/, '').replace(/^www\./, '').toLowerCase()
}

/** What stands in front of the name of the site, with its dot: "login." for login.example.com and nothing for login.com. */
function frontOf(url: URL): string {
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  const name = nameOfSite(url) ?? host
  return host.endsWith(name) ? host.slice(0, host.length - name.length) : ''
}

/**
 * The name of the site of a host, for the question whether a visit was sent to a sign-in. Beside the common endings
 * of two parts it takes two letters of a country behind a part such as "co" or "gov" for one. That is a guess. It
 * stays out of `registeredName`, where a wrong guess would take a host of a site for a foreign one.
 */
function nameOfSite(url: URL): string | null {
  const name = registeredName(url.href)
  const [kind = '', country = '', ...more] = name?.split('.') ?? []
  const isEnding = more.length === 0 && COUNTRY_KINDS.has(kind) && /^[a-z]{2}$/.test(country)
  return isEnding ? url.hostname.replace(/\.$/, '').toLowerCase().split('.').slice(-3).join('.') : name
}

function segments(url: URL): string[] {
  return url.pathname.split('/').filter((segment) => segment !== '')
}

function isSame(one: string[], other: string[]): boolean {
  return one.length === other.length && one.every((segment, n) => segment.toLowerCase() === other[n]?.toLowerCase())
}

/**
 * Whether the query has no field that the visit did not have. Fields can go, come in another order and be written
 * in another way. A new one can be the way back from a sign-in.
 */
function hasQueryOf(from: URL, to: URL): boolean {
  const left = [...from.searchParams].map((field) => JSON.stringify(field))
  for (const field of to.searchParams) {
    const at = left.indexOf(JSON.stringify(field))
    if (at < 0) return false
    left.splice(at, 1)
  }
  return true
}

function isSignInWord(segment = ''): boolean {
  return SIGN_IN_WORDS.has(segment.toLowerCase())
}

/**
 * An address as the user is shown it. A query can hold private data and hide the rest. An address that is
 * not on the web, such as "data:", can be a whole document. Only its scheme is shown.
 */
export function shownAddress(address: string): string {
  const url = URL.parse(address)
  if (url && isWeb(url)) return cut(url.origin + url.pathname, MAX_SHOWN_ADDRESS)
  return `${cut(url?.protocol ?? '', MAX_SHOWN_SCHEME)} (not a web address)`.trim()
}

/**
 * Cuts an address behind its origin and never inside of it: the start of a host can be the name of another
 * one. What stands before the host, a user name and a password, goes first.
 */
export function cutAddress(address: string, limit: number): string {
  if (address.length <= limit) return address
  const url = URL.parse(address)
  if (!url || !isWeb(url)) return cut(address, limit)
  const { origin, protocol, pathname, search, hash } = url
  if (origin.length > MAX_ORIGIN) return `${protocol} (the host is too long)`
  return cut(origin + pathname + search + hash, Math.max(limit, origin.length))
}

/**
 * An address as it is in the activity log. The keys of the query stay and its values do not, because a
 * form can put there what was typed. Undefined when it is no address.
 */
export function loggedAddress(address: string): string | undefined {
  const url = URL.parse(address)
  if (!url) return undefined
  if (!isWeb(url)) return cut(url.protocol, MAX_SHOWN_SCHEME)
  // Only "&" ends a value. Some sites use ";" too, but what comes after it can also be a part of the value.
  // A part without "=" can be the typed text itself, as in "?two+words", so nothing of it stays either.
  const parts = url.search.slice(1).split('&')
  const query = parts.map((part) => (part.includes('=') ? `${part.slice(0, part.indexOf('='))}=…` : part && '…')).join('&')
  return cut(url.origin + url.pathname + (query && `?${query}`), MAX_SHOWN_ADDRESS)
}

/**
 * The site of an address: the last two labels of its host. Null for an address without a host. For a domain
 * such as "co.uk" that takes more than one site for the same, which is the safe side for its only caller.
 */
export function siteOf(address: string): string | null {
  const { hostname = '' } = URL.parse(address) ?? {}
  return hostname === '' ? null : hostname.split('.').slice(-2).join('.')
}

/**
 * The name that a site has registered, such as "example.com" for "www.example.com". Null for an address without a
 * host. Unlike `siteOf` it knows the common endings of two parts and that a number has no parts.
 */
export function registeredName(address: string): string | null {
  const host = (URL.parse(address)?.hostname ?? '').replace(/\.$/, '').toLowerCase()
  if (host === '') return null
  if (host.startsWith('[') || isIP(host) !== 0) return host
  const labels = host.split('.')
  return labels.slice(TWO_PART_ENDINGS.has(labels.slice(-2).join('.')) ? -3 : -2).join('.')
}

function isWeb({ protocol }: URL): boolean {
  return protocol === 'http:' || protocol === 'https:'
}
