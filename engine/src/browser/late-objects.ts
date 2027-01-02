// The browser library keeps one object for its client side for each page, frame and handle. When a page closes, or
// when the library throws old objects away at its limit, it disposes those objects and tells the client side. In
// Patchright 1.66.1 a call that is under way at that moment can still make a new object below one of them, such as
// the handle that `page.$()` answers with. The library announces it below an object that the client side has just
// removed. The client side throws on that message and again on the answer that names the new object, both times
// outside of any call.
//
// Here an object whose parent is disposed is not announced and is taken out again. The answer that names it then
// ends its call with the error of a closed target. Every other message about an object that the client side does
// not have is dropped too, with a warning, because the two sides should agree about those.
//
// Private names of the library are touched only here, in `frame-sessions.ts`, in `frame-objects.ts`, in
// `quiet-start.ts`, in `identity.ts` and in `replaced-documents.ts`. The file goes when Patchright does the same itself.
import type { Page } from 'patchright'
import { log } from '../log.ts'
import { field, hasMethods } from './frame-sessions.ts'

/** What the library itself says for a closed target. */
const CLOSED = 'Target page, context or browser has been closed'

/** How many ids of objects that were left out are kept. A message that names one comes within a few turns. */
const LIMIT = 1_000

/** What the client side says about an object that it does not have. Each text holds the id of that object. */
const MISSING = [
  /^Cannot find parent object (\S*)/,
  /^Cannot find object to "[^"]*": (\S*)/,
  /^Unknown new child: (\S*)/,
  /(\S*) was not bound in the connection$/,
]

/** The private fields of an object that the library keeps for its client side. */
interface Dispatcher {
  _guid: string
  _disposed: boolean
  /** The objects below it. */
  _dispatchers: Pick<Map<string, Dispatcher>, 'values'>
  _dispose: () => void
  _disposeRecursively(error: Error): void
}

/** The private fields of the library's `DispatcherConnection` that are used here. */
interface DispatcherConnection {
  _dispatcherByGuid: Pick<Map<string, Dispatcher>, 'get'>
}

interface DispatcherConnectionPrototype {
  sendCreate: (this: DispatcherConnection, parent: Pick<Dispatcher, '_guid' | '_disposed'>, type: string, guid: string, initializer: unknown) => unknown
}

interface Message {
  /** Only an answer has one, that of its call. */
  id?: number
  guid?: string
  method?: string
  params?: unknown
  result?: unknown
}

/** A call that waits for its answer. */
interface Call {
  type: string
  method: string
  reject(error: Error): void
}

/** The private fields of the library's `Connection`, its client side, that are used here. */
interface Connection {
  _callbacks: Pick<Map<number, Call>, 'get'>
}

interface ConnectionPrototype {
  dispatch: (this: Connection, message: Message) => unknown
}

const changed = new WeakSet<object>()
let hasWarned = false
/** The ids of the objects that were left out, oldest first. */
const leftOut = new Set<string>()
const counts = { leftOut: 0, late: 0, unknown: 0 }

/**
 * How many objects were left out since the process began, how many messages that name one of them were dropped
 * (`late`) and how many that name another object (`unknown`). For tests.
 */
export function lateObjects(): { leftOut: number; late: number; unknown: number } {
  return { ...counts }
}

/**
 * Changes the library once for the whole process. Returns whether it is changed. Never throws: with a library of
 * another shape it changes nothing and warns once.
 */
export function dropLateObjects(page: Page): boolean {
  // Looked at before the shape: a changed method no longer throws the errors that the shape is known by.
  if (isChanged(page)) return true
  const prototypes = findPrototypes(page)
  if (!prototypes) {
    warnOnce()
    return false
  }
  const { client, server } = prototypes
  const { sendCreate } = server
  server.sendCreate = function (...args) {
    try {
      const [parent, , guid] = args
      if (parent._disposed) {
        leaveOut(this, guid)
        return
      }
    } catch {
      warnOnce()
    }
    return sendCreate.apply(this, args)
  }
  const { dispatch } = client
  client.dispatch = function (message) {
    // The library removes the call before it reads the answer, so after an error it can't be found any more.
    const call = message.id === undefined ? undefined : this._callbacks.get(message.id)
    try {
      return dispatch.call(this, message)
    } catch (error) {
      const guid = missingObject(error)
      if (guid === null) throw error
      noteDropped(guid, call?.method ?? message.method)
      call?.reject(new Error(CLOSED))
    }
  }
  changed.add(client)
  return true
}

function warnOnce(): void {
  if (!hasWarned) log.warn('the browser library is not as expected, a fault with objects that come late is not repaired')
  hasWarned = true
}

/** The constructor of the object is still running here and its parent is gone. */
function leaveOut(connection: DispatcherConnection, guid: string): void {
  remember(guid)
  counts.leftOut++
  // Only after the constructor. That of a request makes the object of its response, which looks for the object of
  // the request and makes a new one when it finds none, without end. Others add their listeners last.
  queueMicrotask(() => {
    try {
      takeOut(connection._dispatcherByGuid.get(guid))
    } catch {
      warnOnce()
    }
  })
}

function takeOut(one: Dispatcher | undefined): void {
  if (!one || one._disposed) return
  // What its constructor has made was announced below an object that the client side does not have.
  rememberBelow(one)
  // The library's `_dispose` would also send a message about the object.
  one._disposeRecursively(new Error(CLOSED))
  // For a listener that the library does not take off. A second end of the same object throws.
  one._dispose = () => {}
}

function rememberBelow(one: Dispatcher): void {
  for (const below of one._dispatchers.values()) {
    remember(below._guid)
    rememberBelow(below)
  }
}

function remember(guid: string): void {
  leftOut.add(guid)
  for (const oldest of leftOut) {
    if (leftOut.size <= LIMIT) break
    leftOut.delete(oldest)
  }
}

/** The id of the object that the client side does not have. Null for an error about anything else. */
function missingObject(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  for (const text of MISSING) {
    const guid = text.exec(error.message)?.[1]
    if (guid !== undefined) return guid
  }
  return null
}

function noteDropped(guid: string, method = 'unknown'): void {
  // The part before the @ is the kind of the object. The rest is its id, which stays out of the log.
  const fields = { method, kind: /^([\w-]+)@/.exec(guid)?.[1] ?? 'unknown' }
  if (leftOut.has(guid)) {
    counts.late++
    log.info('a message of the browser library about an object that came too late was dropped', fields)
  } else {
    counts.unknown++
    log.warn('a message of the browser library about an object that it does not know was dropped', fields)
  }
}

function isChanged(page: Page): boolean {
  const client = field(page, '_connection')
  return typeof client === 'object' && client !== null && changed.has(Object.getPrototypeOf(client) as object)
}

/** Null when anything on the way is not as expected. */
function findPrototypes(page: Page): { client: ConnectionPrototype; server: DispatcherConnectionPrototype } | null {
  try {
    const connection = field(page, '_connection')
    if (!hasMethods(connection, 'toImpl')) return null
    if (!(field(connection, '_callbacks') instanceof Map) || !(field(connection, '_objects') instanceof Map)) return null
    const { toImpl } = connection as { toImpl: (one: unknown) => unknown }
    const objects = toImpl(connection)
    if (!(field(objects, '_dispatcherByGuid') instanceof Map)) return null
    // The object of the main frame stands for all objects.
    const frame = (toImpl(page) as { mainFrame(): unknown }).mainFrame()
    const dispatcher = (objects as { existingDispatcher(one: unknown): unknown }).existingDispatcher(frame)
    if (typeof field(dispatcher, '_disposed') !== 'boolean' || !hasMethods(dispatcher, '_disposeRecursively')) return null
    if (!(field(dispatcher, '_dispatchers') instanceof Map)) return null
    const client: unknown = Object.getPrototypeOf(connection)
    const server: unknown = Object.getPrototypeOf(objects)
    if (!hasMethods(client, 'dispatch') || !hasMethods(server, 'sendCreate')) return null
    if (!namesMissing(client as ConnectionPrototype) || !announces(server as DispatcherConnectionPrototype)) return null
    return { client: client as ConnectionPrototype, server: server as DispatcherConnectionPrototype }
  } catch {
    return null
  }
}

/** Tries the library's method on a stand-in with one object: whether it says each time which other one is missing. */
function namesMissing(prototype: ConnectionPrototype): boolean {
  const messages: Message[] = [
    { guid: 'gone@1', method: '__create__', params: { type: 'JSHandle', guid: 'new@1', initializer: { preview: '' } } },
    { guid: 'gone@1', method: 'close', params: {} },
    { guid: 'here@1', method: '__adopt__', params: { guid: 'gone@1' } },
    { id: 1, result: { element: { guid: 'gone@1' } } },
  ]
  return messages.every((message) => {
    const call = { type: 'Frame', method: 'querySelector', resolve: () => {}, reject: () => {} }
    const one = Object.assign(Object.create(prototype) as Connection, { _callbacks: new Map([[1, call]]), _objects: new Map([['here@1', {}]]) })
    try {
      prototype.dispatch.call(one, message)
      return false
    } catch (error) {
      return missingObject(error) === 'gone@1'
    }
  })
}

/** Tries the library's method on a stand-in: whether it announces an object with the ids where they are expected. */
function announces(prototype: DispatcherConnectionPrototype): boolean {
  const sent: Message[] = []
  const one = Object.assign(Object.create(prototype) as DispatcherConnection, {
    _dispatcherByGuid: new Map(),
    onmessage: (message: Message) => void sent.push(message),
  })
  prototype.sendCreate.call(one, { _guid: 'above@1', _disposed: false }, 'JSHandle', 'new@1', { preview: '' })
  const [message] = sent
  return sent.length === 1 && message?.method === '__create__' && message.guid === 'above@1' && field(message.params, 'guid') === 'new@1'
}
