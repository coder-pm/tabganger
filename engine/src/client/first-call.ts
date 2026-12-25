import type { Answer, Call } from './http.ts'
import { ANSWER_CUT, ANSWER_TIMEOUT, ANSWER_TOO_LARGE } from './http.ts'
import type { Address, Connection } from './settings.ts'
import { FAILURE } from './shapes.ts'

/** How long the first call waits. The engine answers it at once. */
export const FIRST_CALL_MS = 10_000

export type Listener =
  /** The answer is the one of the engine. A program that copies it looks the same. */
  | 'tabganger'
  /** The engine answers, but it listens on another port than the one that was called. */
  | 'another port'
  /** The connection was made and no answer came in time. */
  | 'silent'
  /** The connection was made and ended before a byte came back. */
  | 'closed'
  | 'another program'

/**
 * Finds out who listens at the address with a call that has no token, so that another program there does not
 * get it. The code says why there is no connection.
 */
export async function whoListens(
  address: Address,
  call: (connection: Connection, call: Call) => Promise<Answer>,
  { answerMs = FIRST_CALL_MS, signal }: { answerMs?: number | undefined; signal?: AbortSignal | undefined } = {},
): Promise<{ who: Listener } | { who: 'nobody'; code: string }> {
  const answer = await call({ address, token: null }, { method: 'GET', path: '/v1/status', answerMs, ...(signal ? { signal } : {}) })
  if (answer.status === null) return answer.isConnected ? { who: withoutAnswer(answer.code) } : { who: 'nobody', code: answer.code }
  const failure = FAILURE.safeParse(answer.body)
  const code = failure.success ? failure.data.error.code : null
  if (answer.status === 401 && code === 'unauthorized') return { who: 'tabganger' }
  // The engine looks at the port of a request before it looks at the token.
  if (answer.status === 403 && code === 'forbidden') return { who: 'another port' }
  return { who: 'another program' }
}

function withoutAnswer(code: string): Listener {
  if (code === ANSWER_TIMEOUT) return 'silent'
  // The parser of Node.js gives such a code to bytes that are not HTTP.
  const hasSpoken = code === ANSWER_CUT || code === ANSWER_TOO_LARGE || code.startsWith('HPE_')
  return hasSpoken ? 'another program' : 'closed'
}
