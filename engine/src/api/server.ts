import type { IncomingMessage, ServerResponse } from 'node:http'
import { STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { errorFields } from '../errors.ts'
import type { Limits } from '../limits.ts'
import { log } from '../log.ts'
import type { StateMessage } from '../protocol.ts'
import { within } from '../time.ts'
import { ApiError, EndedError, errorBody, toApiError } from './errors.ts'
import { checkRequest } from './gate.ts'
import type { ApiHost } from './routes.ts'
import { addRoutes } from './routes.ts'

// Never "localhost" and never every address: other computers must not reach the API.
const ADDRESS = '127.0.0.1'
const BODY_LIMIT = 1024 * 1024
// A profile name of 64 characters can need 12 bytes for each in a URL.
const MAX_PARAMETER_LENGTH = 1_000
/** Longer than a call that has sent a form takes for its answer. */
const LAST_ANSWERS_MS = 1_500

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

declare module 'fastify' {
  interface FastifyRequest {
    /** Fires when nobody waits for the answer any more. Its reason is an EndedError. */
    caller: AbortSignal
  }
}

/** The HTTP API on one port at a time. */
export class ApiServer {
  readonly #host: ApiHost
  readonly #token: () => string
  readonly #limits: Limits
  /** One for each call that passed the gate and has no answer yet, with its request. */
  readonly #calls = new Map<AbortController, IncomingMessage>()
  /** Servers that still answer. All but the current one take no new connections. */
  readonly #servers = new Set<FastifyInstance>()
  #current: FastifyInstance | null = null
  #view: StateMessage['api']
  #listenError: string | null = null
  #moving: Promise<void> = Promise.resolve()
  /** Set when the engine stops. */
  #closed: EndedError | null = null
  /** Fires then too. */
  readonly #stopping = new AbortController()

  constructor(options: { host: ApiHost; token: () => string; port: number; limits: Limits }) {
    this.#host = options.host
    this.#token = options.token
    this.#limits = options.limits
    this.#view = { listening: false, port: options.port, error: null }
  }

  get view(): StateMessage['api'] {
    return { ...this.#view }
  }

  /** The system's code for the last failure while no port was open, for example "EACCES". The view has one error for all. */
  get listenError(): string | null {
    return this.#listenError
  }

  /**
   * Listens on the port and then leaves the one before. Never rejects: it resolves to the system's code when the
   * port can not be opened, else to null. An open port stays open then.
   */
  listen(port: number): Promise<string | null> {
    const moved = this.#moving.then(() => this.#listen(port))
    this.#moving = moved.then(() => {})
    return moved
  }

  /** Ends every call that has no answer yet. */
  endCalls(reason: EndedError): void {
    for (const call of this.#calls.keys()) call.abort(reason)
  }

  /** Answers every open call and every new one with the reason. */
  refuseAll(reason: EndedError): void {
    this.#closed = reason
    this.#stopping.abort()
    this.endCalls(reason)
  }

  /** Takes no more connections and waits a moment for the last answers to go out. */
  async close(): Promise<void> {
    await this.#moving
    this.#view.listening = false
    this.#current = null
    await Promise.all(
      [...this.#servers].map(async (server) => {
        const closed = this.#retire(server)
        if (await within(closed, LAST_ANSWERS_MS)) return
        server.server.closeAllConnections()
        await closed
      }),
    )
  }

  async #listen(port: number): Promise<string | null> {
    if (this.#closed || (this.#current && this.#view.port === port)) return null
    const server = this.#build()
    try {
      await server.listen({ host: ADDRESS, port })
    } catch (error) {
      log.error('the API can not listen on its port', { port, ...errorFields(error) })
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      if (!this.#current) {
        this.#view = { listening: false, port, error: 'port_in_use' }
        this.#listenError = code
      }
      await server.close()
      return code
    }
    this.#servers.add(server)
    // Calls that came in on the old port still get their answers there.
    if (this.#current) void this.#retire(this.#current)
    this.#current = server
    this.#listenError = null
    // Differs from the one asked for only when that was 0, which picks a free port.
    this.#view = { listening: true, port: portOf(server), error: null }
    return null
  }

  async #retire(server: FastifyInstance): Promise<void> {
    // At once, so that the port is free for the next listener. The answers that are on their way go out first: the
    // close of the framework ends a connection whose answer is not read to its end yet.
    if (server.server.listening) await new Promise((resolve) => server.server.close(resolve))
    await server.close()
    this.#servers.delete(server)
  }

  #build(): FastifyInstance {
    const gate = ({ raw }: FastifyRequest): ApiError | null =>
      checkRequest(
        { target: raw.url ?? '', headers: raw.headersDistinct },
        raw.socket.localPort ?? 0,
        this.#token(),
      )

    // Node would tell the client to send its body before the gate has seen the request.
    const waiting = new WeakSet<ServerResponse>()
    // Their connection closes after the answer that is on its way, so nothing that comes next on them gets one.
    const closing = new WeakSet<Duplex>()
    const noteClose = (request: FastifyRequest, reply: FastifyReply): void => {
      if (reply.getHeader('connection') === 'close') closing.add(request.raw.socket)
    }
    const refuse = async (request: FastifyRequest, reply: FastifyReply, error: ApiError): Promise<FastifyReply> => {
      // The next request can be there before this one has its answer.
      noteClose(request, reply)
      // A client that still waits for its sign to go on sends nothing.
      const isRead = waiting.has(reply.raw) || (await dropBody(request.raw, this.#limits, this.#stopping.signal))
      // What is left of the body would be taken for the next request.
      if (!isRead) reply.header('connection', 'close')
      return sendError(reply, error)
    }

    const server = Fastify({
      // It would write URLs and headers.
      logger: false,
      bodyLimit: BODY_LIMIT,
      exposeHeadRoutes: false,
      routerOptions: { maxParamLength: MAX_PARAMETER_LENGTH },
      // By default a field the API does not know is dropped without a word and "7" passes for 7.
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, discriminator: true, allowUnionTypes: true } },
      // Without this Node answers a request that has no Host by itself, before the gate.
      http: { requireHostHeader: false },
      // The framework's own answer has another shape and does not pass the gate.
      return503OnClosing: false,
      // A URL that can't be decoded never reaches a hook.
      frameworkErrors: (error, request, reply) => {
        prepare(request, reply)
        void refuse(request, reply, gate(request) ?? frameworkError(error))
      },
      clientErrorHandler: (error, socket) => answerBrokenRequest(error, socket, this.#hasCallOn(socket)),
    })
    server.removeContentTypeParser('text/plain')
    // Node would refuse an Expect header it does not know by itself.
    server.server.on('checkExpectation', (request, response) => server.routing(request, response))
    server.server.on('checkContinue', (request, response) => {
      waiting.add(response)
      server.routing(request, response)
    })
    // By default Node drops every header after the first 1,000 without a word, so the gate would not
    // see them. The limit on their size stays.
    server.server.maxHeadersCount = 0

    server.decorateRequest('caller')
    server.addHook('onRequest', (request, reply, done) => {
      prepare(request, reply)
      const refusal = closing.has(request.raw.socket) ? connectionCloses() : (gate(request) ?? this.#closed)
      if (refusal) return done(refusal)
      request.caller = this.#openCall(request.raw, reply.raw)
      if (waiting.delete(reply.raw)) reply.raw.writeContinue()
      done()
    })
    server.addHook('preHandler', (request, _reply, done) => {
      // The token can change while a slow body still arrives.
      if (request.caller.aborted) done(request.caller.reason as EndedError)
      else done()
    })
    server.addHook('onSend', (request, reply, _payload, done) => {
      if (!server.server.listening) reply.header('connection', 'close')
      noteClose(request, reply)
      done()
    })
    server.setErrorHandler((error: FastifyError, request, reply) => refuse(request, reply, frameworkError(error)))
    server.setNotFoundHandler((request, reply) =>
      refuse(request, reply, new ApiError('not_found', 'The API has no such call. Check the method and the path.')),
    )
    void server.register(
      (routes, _options, done) => {
        addRoutes(routes, this.#host)
        done()
      },
      { prefix: '/v1' },
    )
    return server
  }

  /** Whether a call that was read to its end waits for its answer on this connection. A fault in its own body is not behind it. */
  #hasCallOn(socket: Duplex): boolean {
    return [...this.#calls.values()].some((request) => request.socket === socket && request.complete)
  }

  #openCall(request: IncomingMessage, response: ServerResponse): AbortSignal {
    const call = new AbortController()
    this.#calls.set(call, request)
    // The close of the request fires in normal operation too. Only this one tells that the client
    // went away before it had its answer.
    response.once('close', () => {
      this.#calls.delete(call)
      if (!response.writableFinished) {
        call.abort(new EndedError('client_gone', 'internal', 'The client closed the connection.'))
      }
    })
    return call.signal
  }
}

function portOf(server: FastifyInstance): number {
  const address = server.server.address()
  return typeof address === 'object' && address ? address.port : 0
}

function prepare(request: FastifyRequest, reply: FastifyReply): void {
  void reply.headers(HEADERS)
  const started = performance.now()
  const { raw } = reply
  raw.once('close', () => {
    log.info('api', {
      method: request.method,
      // The pattern. The path can hold the name of a profile.
      route: request.routeOptions.url ?? 'unknown',
      status: raw.writableFinished ? raw.statusCode : 499,
      ms: Math.round(performance.now() - started),
    })
  })
}

function sendError(reply: FastifyReply, error: ApiError): FastifyReply {
  return reply.code(error.status).send(errorBody(error))
}

/**
 * Reads the rest of the body and throws it away. A client that is still writing when the connection
 * closes can lose the answer. Resolves to false when the body goes on after the limits or when the
 * engine stops. Never rejects.
 */
function dropBody(request: IncomingMessage, { refusedBodyMs, refusedBodyBytes }: Limits, stopping: AbortSignal): Promise<boolean> {
  const { headers } = request
  const hasBody = Number(headers['content-length'] ?? 0) > 0 || headers['transfer-encoding'] !== undefined
  if (!hasBody || request.complete || request.destroyed) return Promise.resolve(true)
  if (stopping.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    let size = 0
    const end = (isRead: boolean): void => {
      clearTimeout(timer)
      request.off('data', count).off('end', ended).off('close', ended)
      stopping.removeEventListener('abort', stop)
      request.pause()
      resolve(isRead)
    }
    const count = (chunk: Buffer): void => {
      size += chunk.length
      if (size > refusedBodyBytes) end(false)
    }
    const ended = (): void => end(true)
    const stop = (): void => end(false)
    const timer = setTimeout(stop, refusedBodyMs)
    stopping.addEventListener('abort', stop, { once: true })
    request.on('data', count).on('end', ended).on('close', ended)
  })
}

/** For a request that is not carried out. The connection closes before this could go out. */
function connectionCloses(): ApiError {
  return new ApiError('bad_request', 'The connection closes after the answer before this one. Send the request again on a new connection.')
}

/** Puts the framework's own errors into the words of the API. Its messages can quote the request. */
function frameworkError(error: FastifyError | Error): ApiError {
  if (!('code' in error) || error instanceof ApiError) return toApiError(error)
  if (error.validation) return error.validationContext === 'querystring' ? invalidQuery() : invalidBody(error.validation)
  switch (error.code) {
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return new ApiError('unsupported_media_type', 'The body must be JSON. Send it with the Content-Type application/json.')
    case 'FST_ERR_CTP_BODY_TOO_LARGE':
      return new ApiError('too_large', 'The body is larger than 1 MB. Send a smaller one.')
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
      return new ApiError('bad_request', 'The body is empty. Send a JSON object or leave out the Content-Type header.')
    case 'FST_ERR_CTP_INVALID_JSON_BODY':
      return new ApiError('bad_request', 'The body is not valid JSON. Correct it and try again.')
    case 'FST_ERR_BAD_URL':
      return new ApiError('bad_request', 'The path is not valid. Encode special characters with a percent sign.')
  }
  const { statusCode } = error
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return new ApiError('bad_request', 'The request is not valid. Check it and try again.')
  }
  return toApiError(error)
}

/** Only its keys can be wrong here. The name of an unknown one is a value of the caller. */
function invalidQuery(): ApiError {
  return new ApiError('bad_request', 'The query has a value this call does not take or has one of them twice. Correct it and try again.')
}

function invalidBody(problems: NonNullable<FastifyError['validation']>): ApiError {
  const error = describeProblem(problems)
  const index = /^\/(?:actions|fields)\/(\d+)/.exec(problems[0]?.instancePath ?? '')?.[1]
  return index === undefined ? error : error.with({ index: Number(index) })
}

function describeProblem([problem]: NonNullable<FastifyError['validation']>): ApiError {
  // Only fields of the schema are named. The name of an unknown field is a value of the caller.
  if (problem?.keyword === 'additionalProperties') {
    return new ApiError('bad_request', 'The body has a field this call does not take. Remove it and try again.')
  }
  if (problem?.keyword === 'required') {
    return new ApiError('bad_request', `The field "${String(problem.params.missingProperty)}" is missing. Add it and try again.`)
  }
  if (problem?.keyword === 'discriminator') {
    return new ApiError('bad_request', 'The type of an action is missing or unknown. Use click, type, select, upload, scroll, press or wait.')
  }
  const field = problem?.instancePath.split('/').at(-1)
  if (field !== undefined && /^\d+$/.test(field)) {
    return new ApiError('bad_request', 'Each entry of the list must be a JSON object. Correct it and try again.')
  }
  if (!field) return new ApiError('bad_request', 'The body must be a JSON object. Send one with the fields of this call.')
  return new ApiError('bad_request', `The field "${field}" ${problem?.message}. Correct it and try again.`)
}

/**
 * Bytes that are not an HTTP request. There is no request to check, so the answer says nothing else. Behind a
 * call that waits for its answer the client would take it for the answer of that call or for a part of its file,
 * so the connection ends without one.
 */
function answerBrokenRequest(error: Error & { code?: string }, socket: Duplex, isBehindCall: boolean): void {
  if (error.code === 'ECONNRESET' || !socket.writable) {
    socket.destroy()
    return
  }
  const refusal =
    error.code === 'HPE_HEADER_OVERFLOW'
      ? new ApiError('too_large', 'The headers of the request are too large. Send smaller ones.')
      : new ApiError('bad_request', 'The request is not valid HTTP. Check the client.')
  const body = JSON.stringify(errorBody(refusal))
  const headers = {
    ...HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  }
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
  log.warn('a request that is not valid HTTP was refused', { status: refusal.status })
  if (isBehindCall) {
    socket.destroy()
    return
  }
  socket.end(
    [`HTTP/1.1 ${refusal.status} ${STATUS_CODES[refusal.status]}`, ...lines, '', body].join('\r\n'),
    () => socket.destroy(),
  )
}
