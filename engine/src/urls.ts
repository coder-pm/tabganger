import { ApiError } from './api/errors.ts'
import { cut } from './cut.ts'

const MAX_URL_LENGTH = 8_000
/** An address in a question is cut after this many characters. */
const MAX_SHOWN_ADDRESS = 2_000
const MAX_SHOWN_SCHEME = 50

const SIGN_IN_WORDS = new Set(['login', 'log-in', 'signin', 'sign-in', 'sign_in', 'sso', 'auth', 'authenticate'])
const SIGN_IN_HOST = /^(accounts|login|signin|auth|sso)\./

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
 * word: /login is such a page and /auth/settings is not.
 */
export function sentToSignIn(requested: string, final: string): boolean {
  const from = new URL(requested)
  const to = URL.parse(final)
  if (!to || place(from) === place(to)) return false
  if (isSignInWord(segments(from).at(-1))) return false
  return segments(to).some(isSignInWord) || (hasSignInHost(to) && !hasSignInHost(from))
}

/** The address without what sites change in every redirect: scheme, "www." and a last slash. */
function place(url: URL): string {
  return url.host.replace(/^www\./, '') + url.pathname.replace(/\/$/, '') + url.search + url.hash
}

function segments(url: URL): string[] {
  return url.pathname.split('/').filter((segment) => segment !== '')
}

function isSignInWord(segment = ''): boolean {
  return SIGN_IN_WORDS.has(segment.toLowerCase())
}

function hasSignInHost(url: URL): boolean {
  return SIGN_IN_HOST.test(url.hostname)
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

function isWeb({ protocol }: URL): boolean {
  return protocol === 'http:' || protocol === 'https:'
}
