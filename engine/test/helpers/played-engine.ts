import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { onCleanup } from './cleanup.ts'

interface Asked {
  method: string | undefined
  path: string | undefined
  body: unknown
  headers: IncomingMessage['headers']
}

/** What the played engine answers. A function does with the connection what it wants. */
export type Reply = { status: number; body?: unknown } | ((response: ServerResponse) => void)

export const failure = (status: number, code: string, message = 'The message of the engine.', rest: object = {}): Reply => ({ status, body: { error: { code, message, ...rest } } })
export const hold = (): void => {}
export const cutOff = (response: ServerResponse): void => void response.socket?.destroy()
/** An answer of 65 MB. */
export const flood = (response: ServerResponse): void => {
  const chunk = Buffer.alloc(1024 * 1024, 'a')
  for (let n = 0; n < 65; n++) response.write(chunk)
  response.end()
}

export interface Played {
  port: number
  /** Every request with a token. */
  asked: Asked[]
  /** One for each of them. The last one stays. */
  replies: Reply[]
  /** The paths of the requests without a token, and the answer to them. */
  first: Array<string | undefined>
  firstReply: Reply
  /** How many clients hung up before their answer. */
  hangUps: number
}

/** A web server that plays the engine. Like the engine, it answers a call without a token with 401. */
export async function play(t: TestContext, ...replies: Reply[]): Promise<Played> {
  const played: Played = { port: 0, asked: [], replies, first: [], firstReply: failure(401, 'unauthorized', 'The token is missing.'), hangUps: 0 }
  const server = createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
    request.once('end', () => {
      const { method, url: path, headers } = request
      response.once('close', () => {
        if (!response.writableFinished) played.hangUps++
      })
      let reply: Reply | undefined
      if (headers.authorization === undefined) {
        played.first.push(`${method} ${path}`)
        reply = played.firstReply
      } else {
        played.asked.push({ method, path, headers, body: text === '' ? undefined : JSON.parse(text) })
        reply = played.replies.length > 1 ? played.replies.shift() : played.replies[0]
      }
      if (typeof reply === 'function') return reply(response)
      response.writeHead(reply?.status ?? 500, { 'content-type': 'application/json' }).end(reply?.body === undefined ? undefined : JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  played.port = (server.address() as AddressInfo).port
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  return played
}
