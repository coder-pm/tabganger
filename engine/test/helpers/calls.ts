import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { IncomingMessage } from 'node:http'
import type { TestContext } from 'node:test'
import { onCleanup } from './cleanup.ts'

/**
 * The calls that have reached the engine in this process from here on, each with its whole body. By then the engine
 * works on it or has put it behind the other calls on its tab.
 */
export function watchCalls(t: TestContext): () => string[] {
  const requests: IncomingMessage[] = []
  const note = (message: unknown): void => {
    const { request } = message as { request: IncomingMessage }
    // The test site is in this process too.
    if (request.url?.startsWith('/v1/')) requests.push(request)
  }
  subscribe('http.server.request.start', note)
  onCleanup(t, () => void unsubscribe('http.server.request.start', note))
  return () => requests.filter(({ complete }) => complete).map(({ method, url }) => `${method} ${url}`)
}
