import { ApiError } from './api/errors.ts'

const MAX_URL_LENGTH = 8_000

const SIGN_IN_WORDS = new Set(['login', 'log-in', 'signin', 'sign-in', 'sign_in', 'sso', 'auth', 'authenticate'])
const SIGN_IN_HOST = /^(accounts|login|signin|auth|sso)\./

/** Checks a URL an agent wants to open and returns it in the form the browser gets. */
export function parseWebUrl(input: string): string {
  if (input.length > MAX_URL_LENGTH) {
    throw new ApiError('bad_request', `The URL is too long. Use ${MAX_URL_LENGTH} characters or fewer.`)
  }
  const url = URL.parse(input)
  if (!url) throw new ApiError('bad_request', 'The URL is not valid. Send a full address that starts with http or https.')
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ApiError('bad_request', 'Only http and https addresses can be opened. Send one of those.')
  }
  if (url.username !== '' || url.password !== '') {
    throw new ApiError('bad_request', 'The URL has a user name or a password in it. Remove it and try again.')
  }
  return url.href
}

/**
 * Whether a site answered a visit by sending the tab to a page to sign in. A rule of thumb. The
 * sign has to be new: a visit to a page that is itself a sign-in page is what the agent asked for.
 */
export function sentToSignIn(requested: string, final: string): boolean {
  const from = new URL(requested)
  const to = URL.parse(final)
  if (!to || place(from) === place(to)) return false
  return (hasSignInWord(to) && !hasSignInWord(from)) || (hasSignInHost(to) && !hasSignInHost(from))
}

/** The address without what sites change in every redirect: scheme, "www." and a last slash. */
function place(url: URL): string {
  return url.host.replace(/^www\./, '') + url.pathname.replace(/\/$/, '') + url.search + url.hash
}

function hasSignInWord(url: URL): boolean {
  return url.pathname.split('/').some((segment) => SIGN_IN_WORDS.has(segment.toLowerCase()))
}

function hasSignInHost(url: URL): boolean {
  return SIGN_IN_HOST.test(url.hostname)
}
