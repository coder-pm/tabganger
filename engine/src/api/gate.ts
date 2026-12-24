import { createHash, timingSafeEqual } from 'node:crypto'
import { MIN_TOKEN_LENGTH } from '../protocol.ts'
import { ApiError } from './errors.ts'

export interface RequestHead {
  /** The second word of the request line. */
  target: string
  /** Every value of every header, under its name in lower case. */
  headers: NodeJS.Dict<string[]>
}

/**
 * Decides whether a request may pass. Returns null or the reason it is refused.
 *
 * The first three checks keep out web pages that try to reach the API through the user's own
 * browser. They come before the token, so a page that has learned the token is still refused.
 */
export function checkRequest({ target, headers }: RequestHead, port: number, token: string): ApiError | null {
  const own = `127.0.0.1:${port}`
  const hosts = headers.host ?? []
  // A target with a host in it wins over the Host header.
  if (hosts.length !== 1 || hosts[0] !== own || !(target.startsWith('/') || target.startsWith(`http://${own}/`))) {
    return new ApiError('forbidden', 'The host of the request is not the API. Use 127.0.0.1 and the port of the API.')
  }
  if (headers.origin !== undefined) {
    return new ApiError('forbidden', 'The API refuses calls from web pages. Send the request without an Origin header.')
  }
  const site = headers['sec-fetch-site']
  if (site !== undefined && site.join() !== 'none') {
    return new ApiError('forbidden', 'The API refuses calls from web pages. Send the request without a Sec-Fetch-Site header.')
  }
  const sent = /^Bearer (.+)$/i.exec(headers.authorization?.[0] ?? '')?.[1] ?? ''
  if (!sameToken(sent, token)) {
    return new ApiError('unauthorized', 'The API token is missing or wrong. Send it in the header "Authorization: Bearer".')
  }
  return null
}

function sameToken(sent: string, token: string): boolean {
  if (sent.length < MIN_TOKEN_LENGTH || token.length < MIN_TOKEN_LENGTH) return false
  // Equal lengths are what timingSafeEqual needs, and the hash hides the length of the token.
  return timingSafeEqual(sha256(sent), sha256(token))
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}
