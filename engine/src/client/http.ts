import { request } from 'node:http'
import type { Connection } from './settings.ts'

const CONNECT_MS = 5_000
const KEEP_ALIVE_MS = 30_000

/** The code of a call whose connection was not made in time. */
export const CONNECT_TIMEOUT = 'CONNECT_TIMEOUT'

export interface Call {
  method: string
  /** From the root of the server, for example `/v1/status`. */
  path: string
  /** Sent as JSON. */
  body?: unknown
  /** Ends the call. The engine sees that the client hung up. */
  signal?: AbortSignal
}

export type Answer =
  /** `body` is undefined when it is not JSON. */
  | { isConnected: true; status: number; body: unknown }
  /** No whole answer came. Without a connection nothing reached the engine. With one it may have worked. */
  | { isConnected: boolean; status: null; code: string }

/**
 * Calls the engine and waits for the answer without a limit, because the engine ends every call by itself.
 * A redirect is an answer like any other: following it would carry the token elsewhere.
 */
export function call({ address, token }: Connection, { method, path, body, signal }: Call, connectMs = CONNECT_MS): Promise<Answer> {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    let isConnected = false
    const sent = request({
      // A shared agent would close a connection that says nothing for a few seconds.
      agent: false,
      host: address.host,
      port: address.port,
      method,
      path,
      headers: {
        // The engine takes no other, also when the client reaches it under another name.
        Host: `127.0.0.1:${address.port}`,
        ...(token === null ? {} : { Authorization: `Bearer ${token.value}` }),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
      ...(signal === undefined ? {} : { signal }),
    })
    const fail = (error?: Error): void => {
      clearTimeout(timer)
      resolve({ isConnected, status: null, code: signal?.aborted ? 'ABORT_ERR' : codeOf(error) })
    }
    const timer = setTimeout(() => sent.destroy(Object.assign(new Error('no connection'), { code: CONNECT_TIMEOUT })), connectMs)
    sent.once('socket', (socket) => {
      socket.setKeepAlive(true, KEEP_ALIVE_MS)
      socket.once('connect', () => {
        isConnected = true
        clearTimeout(timer)
      })
    })
    sent.once('response', (response) => {
      let text = ''
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
      response.on('error', fail)
      response.once('end', () => resolve({ isConnected: true, status: response.statusCode ?? 0, body: parse(text) }))
    })
    sent.on('error', fail)
    // The last event of every request. It counts only when none of the others came.
    sent.once('close', () => fail())
    sent.end(payload)
  })
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A name with several addresses fails with one error for each. A refusal says more than a missing route. */
function codeOf(error: NodeJS.ErrnoException | undefined): string {
  const errors = error instanceof AggregateError ? (error.errors as NodeJS.ErrnoException[]) : [error]
  const codes = errors.map((one) => one?.code ?? 'ECONNRESET')
  return codes.find((code) => code === 'ECONNREFUSED') ?? codes[0] ?? 'ECONNRESET'
}
