import { request } from 'node:http'
import type { Connection } from './settings.ts'
import { hostToCall } from './settings.ts'

const CONNECT_MS = 5_000
const KEEP_ALIVE_MS = 30_000
/** More than any answer of the engine has. */
const MAX_BYTES = 64 * 1024 * 1024

/** The code of a call whose connection was not made in time. */
export const CONNECT_TIMEOUT = 'CONNECT_TIMEOUT'
/** The code of one that was connected and had no whole answer in its time. */
export const ANSWER_TIMEOUT = 'ANSWER_TIMEOUT'
/** The code of one whose answer goes on after the largest size. */
export const ANSWER_TOO_LARGE = 'ANSWER_TOO_LARGE'
/** The code of one whose connection ended after the first bytes of an answer. */
export const ANSWER_CUT = 'ANSWER_CUT'

export interface Call {
  method: string
  /** From the root of the server, for example `/v1/status`. */
  path: string
  /** Sent as JSON. */
  body?: unknown
  /** Ends the call. The engine sees that the client hung up. */
  signal?: AbortSignal
  /** How long the whole answer may take once the connection is made. Without it there is no limit. */
  answerMs?: number
  /** The answer with status 200 is a file. Its bytes are not read as JSON. */
  isFile?: boolean
}

export interface ReceivedFile {
  bytes: Buffer
  type: string | undefined
  /** The engine says that the file does not hold the whole page. */
  isTruncated: boolean
}

export type Answer =
  /** `body` is undefined when it is not JSON. */
  | { isConnected: true; status: number; body: unknown; file?: ReceivedFile }
  /** No whole answer came. Without a connection nothing reached the engine. With one it may have worked. */
  | NoAnswer

export interface NoAnswer {
  isConnected: boolean
  status: null
  code: string
}

/** Calls the engine. A redirect is an answer like any other: following it would carry the token elsewhere. */
export function call(
  { address, token }: Connection,
  { method, path, body, signal, answerMs, isFile = false }: Call,
  connectMs = CONNECT_MS,
  maxBytes = MAX_BYTES,
): Promise<Answer> {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    let isConnected = false
    let timer: NodeJS.Timeout | undefined
    const sent = request({
      // A shared agent would close a connection that says nothing for a few seconds.
      agent: false,
      host: hostToCall(address),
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
    // Only the first answer counts. Whatever the end of the connection brings after it is nothing new.
    const finish = (answer: Answer): void => {
      clearTimeout(timer)
      resolve(answer)
    }
    const giveUp = (code: string): void => {
      finish({ isConnected, status: null, code })
      sent.destroy()
    }
    const fail = (error?: Error): void => {
      const code = codeOf(error)
      const isCut = code === 'ECONNRESET' && (sent.socket?.bytesRead ?? 0) > 0
      finish({ isConnected, status: null, code: signal?.aborted ? 'ABORT_ERR' : isCut ? ANSWER_CUT : code })
    }
    timer = setTimeout(() => giveUp(CONNECT_TIMEOUT), connectMs)
    sent.once('socket', (socket) => {
      socket.setKeepAlive(true, KEEP_ALIVE_MS)
      socket.once('connect', () => {
        isConnected = true
        clearTimeout(timer)
        if (answerMs !== undefined) timer = setTimeout(() => giveUp(ANSWER_TIMEOUT), answerMs)
      })
    })
    sent.once('response', (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) giveUp(ANSWER_TOO_LARGE)
        else chunks.push(chunk)
      })
      response.on('error', fail)
      response.once('end', () => {
        const { statusCode: status = 0, headers } = response
        const bytes = Buffer.concat(chunks)
        if (isFile && status === 200) {
          const file = { bytes, type: headers['content-type'], isTruncated: headers['x-tabganger-truncated'] === 'true' }
          finish({ isConnected: true, status, body: undefined, file })
        } else {
          finish({ isConnected: true, status, body: parse(bytes.toString('utf8')) })
        }
      })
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
