import assert from 'node:assert/strict'
import { connect } from 'node:net'
import type { ActionResult } from '../../src/actions.ts'
import type { Happened } from '../../src/happenings.ts'
import type { TabView } from '../../src/tabs.ts'
import { TOKEN } from './environment.ts'

export interface Answer {
  status: number
  headers: Headers
  /** The parsed body, or null when there is none. */
  body: unknown
}

export interface FileAnswer {
  headers: Headers
  bytes: Buffer
}

export interface Failure {
  message: string
  tabId: string | undefined
  index: number | undefined
  results: Array<ActionResult<TabView>> | undefined
  happened?: Happened<TabView>
  submitted?: true
  mayHaveSent?: true
  headless?: true
}

/** What an error with `mayHaveSent` has behind its own words, unless these say it already. */
export const MAY_HAVE_SENT = 'This call may have sent data to the site before that. Read the content of the page before you repeat anything.'

interface CallOptions {
  body?: unknown
  /** Sent as it is, in place of `body`. */
  text?: string
  token?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

/** An agent that calls the API on this port. */
export class Agent {
  readonly port: number

  constructor(port: number) {
    this.port = port
  }

  async call(method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    const response = await this.#send(method, path, options)
    const answer = await response.text()
    return { status: response.status, headers: response.headers, body: answer === '' ? null : JSON.parse(answer) }
  }

  /** Captures a tab, or a URL with the path /capture, and expects a file. */
  async capture(path: string, body: Record<string, unknown>): Promise<FileAnswer> {
    const response = await this.#send('POST', path, { body })
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(response.status, 200, response.status === 200 ? '' : bytes.toString())
    assert.equal(response.headers.get('content-length'), String(bytes.length))
    assert.equal(response.headers.get('content-type'), body.format === 'png' ? 'image/png' : 'application/pdf')
    return { headers: response.headers, bytes }
  }

  #send(method: string, path: string, options: CallOptions): Promise<Response> {
    const { body, text, token = TOKEN, headers = {}, signal } = options
    const sent = text ?? (body === undefined ? undefined : JSON.stringify(body))
    return fetch(`http://127.0.0.1:${this.port}/v1${path}`, {
      method,
      headers: {
        ...(token === '' ? {} : { Authorization: `Bearer ${token}` }),
        ...(sent === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(sent === undefined ? {} : { body: sent }),
      ...(signal ? { signal } : {}),
    })
  }

  /** Calls and expects an error with this status and code. Returns the rest of it. */
  async fails(
    status: number,
    code: string,
    method: string,
    path: string,
    options?: CallOptions,
  ): Promise<Failure> {
    const answer = await this.call(method, path, options)
    assertError(answer, status, code)
    const { message, tabId, index, results, happened, submitted, mayHaveSent, headless } = (answer.body as { error: Partial<Failure> & { message: string } }).error
    return { message, tabId, index, results, ...(happened ? { happened } : {}), ...(submitted ? { submitted } : {}), ...(mayHaveSent ? { mayHaveSent } : {}), ...(headless ? { headless } : {}) }
  }

  async openTab(profile: string, url: string, fields: Record<string, unknown> = {}): Promise<TabView> {
    const answer = await this.call('POST', `/profiles/${profile}/tabs`, { body: { url, ...fields } })
    assert.equal(answer.status, 201, JSON.stringify(answer.body))
    return (answer.body as { tab: TabView }).tab
  }

  async navigate(tabId: string, url: string, fields: Record<string, unknown> = {}): Promise<TabView> {
    const answer = await this.call('POST', `/tabs/${tabId}/navigate`, { body: { url, ...fields } })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return (answer.body as { tab: TabView }).tab
  }

  async tabs(profile: string): Promise<TabView[]> {
    const answer = await this.call('GET', `/profiles/${profile}/tabs`)
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return (answer.body as { tabs: TabView[] }).tabs
  }
}

/** The one shape of every error. */
export function assertError(answer: Pick<Answer, 'status' | 'body'>, status: number, code: string): void {
  const { error = {} } = (answer.body ?? {}) as { error?: Record<string, unknown> }
  // With the answer, so that a wrong one says why it came.
  assert.deepEqual([answer.status, error.code], [status, code], `${answer.status} ${JSON.stringify(answer.body).slice(0, 600)} is not ${status} ${code}`)
  const { message, tabId, index, results, happened, submitted, mayHaveSent, headless } = error
  assert.deepEqual(Object.keys(answer.body as object), ['error'])
  assert.deepEqual(Object.keys(error), ['code', 'message', ...Object.entries({ tabId, index, results, happened, submitted, mayHaveSent, headless }).flatMap(([name, value]) => (value === undefined ? [] : [name]))])
  assert.ok(typeof message === 'string' && message !== '')
  assert.doesNotMatch(message, /[\u2014;!]|, and/, 'the writing rules')
  assert.ok(tabId === undefined || typeof tabId === 'string')
  assert.ok(index === undefined || Number.isInteger(index))
  assert.ok(submitted === undefined || submitted === true)
  assert.ok(mayHaveSent === undefined || (mayHaveSent === true && submitted === undefined))
  assert.ok(headless === undefined || headless === true)
  for (const list of happened === undefined ? [] : [happened, ...(Object.values(happened as object) as unknown[])]) assert.ok(Object.keys(list as object).length > 0, 'nothing is there without an entry')
  if (submitted) {
    assert.match(message, / This call can have sent a form before that\. Read the content of the page before you do anything else\.$/)
    assert.doesNotMatch(message, /[Nn]othing was|sent nothing|did not send|did not let|again/)
  }
  // Its own words stay in front. It says it once.
  if (mayHaveSent) assert.ok(message.endsWith(`. ${MAY_HAVE_SENT}`) !== message.includes('may have sent it.'), message)
  else assert.ok(!message.includes('may have sent data'), message)
  assert.ok(results === undefined || (Array.isArray(results) && results.length === index))
}

/** Sends the bytes as they are and returns everything that comes back until the end. */
export async function sendRaw(port: number, request: string, host = '127.0.0.1'): Promise<Answer> {
  const socket = connect({ port, host })
  const chunks: Buffer[] = []
  socket.on('data', (chunk) => chunks.push(chunk))
  // The server may close before it has read everything.
  socket.on('error', () => {})
  socket.write(request)
  await new Promise((resolve) => socket.once('close', resolve))
  const [head = '', body = ''] = Buffer.concat(chunks).toString('utf8').split('\r\n\r\n')
  const [first = '', ...lines] = head.split('\r\n')
  const headers = new Headers(lines.map((line) => line.split(': ', 2) as [string, string]))
  return { status: Number(first.split(' ')[1]), headers, body: body === '' ? null : JSON.parse(body) }
}

/** A request as text. Every header is the test's own choice. */
export function rawRequest(line: string, headers: string[], body = ''): string {
  return [line, ...headers, 'Connection: close', '', body].join('\r\n')
}
