import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import type { Page } from 'patchright'
import { dropLateObjects, lateObjects } from '../../src/browser/late-objects.ts'
import { captureLog } from '../helpers/log.ts'

const WARNING = / warn the browser library is not as expected, a fault with objects that come late is not repaired\n/g
const CLOSED = 'Target page, context or browser has been closed'

interface Message {
  id?: number
  guid?: string
  method?: string
  params?: { guid?: string }
  result?: { names?: string; fault?: string; element?: { guid: string } }
}

/** A page with both sides of the browser library behind it. */
function played() {
  /** What the client side says about an object that it does not have. */
  const texts = {
    parent: (guid: string, made: string) => `Cannot find parent object ${guid} to create ${made}`,
    object: (guid: string, method: string) => `Cannot find object to "${method}": ${guid}`,
    child: (guid: string) => `Unknown new child: ${guid}`,
    named: (guid: string) => `Object with guid ${guid} was not bound in the connection`,
  }
  /** Every call of the library's own `sendCreate` with its `this`. */
  const created: unknown[][] = []

  class PlayedObject {
    readonly _guid: string
    readonly _dispatchers = new Map<string, PlayedObject>()
    _disposed = false
    timesDisposed = 0

    constructor(guid: string) {
      this._guid = guid
    }

    _disposeRecursively(error: Error): void {
      assert.equal(error.message, CLOSED)
      this._disposed = true
      this.timesDisposed++
      objects._dispatcherByGuid.delete(this._guid)
    }
  }
  class PlayedObjects {
    readonly _dispatcherByGuid = new Map<string, PlayedObject>()
    readonly sent: Message[] = []

    onmessage(message: Message): void {
      this.sent.push(message)
    }

    existingDispatcher(one: unknown): PlayedObject | undefined {
      return one === mainFrame ? main : undefined
    }

    sendCreate(...args: unknown[]): unknown {
      const [parent, type, guid, initializer] = args as [PlayedObject, string, string, unknown]
      created.push([this, ...args])
      this.onmessage({ guid: parent._guid, method: '__create__', params: { type, initializer, guid } as { guid: string } })
      return 'announced'
    }
  }
  class PlayedClient {
    readonly _callbacks = new Map<number, { type: string; method: string; resolve(value: unknown): void; reject(error: Error): void }>()
    readonly _objects = new Map<string, object>([['page@1', {}]])

    toImpl(one: unknown): unknown {
      return one === client ? objects : { mainFrame: () => mainFrame }
    }

    dispatch({ id, guid = '', method = '', params, result }: Message): unknown {
      if (id !== undefined) {
        const call = this._callbacks.get(id)
        if (!call) throw new Error(`Cannot find command to respond: ${id}`)
        this._callbacks.delete(id)
        if (result?.fault) throw new Error(result.fault)
        const named = result?.element?.guid
        if (named && !this._objects.has(named)) throw new Error(texts.named(named))
        call.resolve(result)
        return 'answered'
      }
      const other = params?.guid ?? ''
      if (method === '__create__' && !this._objects.has(guid)) throw new Error(texts.parent(guid, other))
      if (!this._objects.has(guid)) throw new Error(texts.object(guid, method))
      if (method === '__adopt__' && !this._objects.has(other)) throw new Error(texts.child(other))
      if (method === 'fault') throw new Error('A listener failed')
      return 'heard'
    }
  }
  const mainFrame = {}
  const main = new PlayedObject('frame@main')
  const objects = new PlayedObjects()
  const client = new PlayedClient()
  /** Makes an object below another one as the library does. */
  const make = (parent: PlayedObject, guid: string): PlayedObject => {
    const one = new PlayedObject(guid)
    objects._dispatcherByGuid.set(guid, one)
    objects.sendCreate(parent, 'JSHandle', guid, {})
    return one
  }
  /** Begins a call. Returns how it ended. */
  const call = (id: number): { ended: () => unknown } => {
    let end: unknown = 'waiting'
    client._callbacks.set(id, { type: 'Frame', method: 'querySelector', resolve: (value) => void (end = value), reject: (error) => void (end = error) })
    return { ended: () => end }
  }
  const gone = new PlayedObject('frame@gone')
  gone._disposed = true
  return {
    page: { _connection: client } as unknown as Page,
    texts,
    created,
    main,
    /** An object that is disposed. */
    gone,
    objects,
    client,
    make,
    call,
    prototypes: [PlayedClient.prototype, PlayedObjects.prototype, PlayedObject.prototype] as const,
  }
}

type Played = ReturnType<typeof played>

/** The warning comes once in the life of the module, so a test that counts it takes a module of its own. */
async function freshModule(name: string): Promise<{ dropLateObjects: typeof dropLateObjects; lateObjects: typeof lateObjects }> {
  return (await import(`../../src/browser/late-objects.ts?${name}`)) as { dropLateObjects: typeof dropLateObjects; lateObjects: typeof lateObjects }
}

const methodsOf = ({ prototypes }: Played): unknown[] => prototypes.map((one) => Object.getOwnPropertyDescriptors(one))

test('a library of another shape is left as it is with one warning', async (t) => {
  const fresh = await freshModule('shape')
  const log = captureLog(t)
  const shapes: Record<string, (one: Played) => void> = {
    'no way to the objects': ({ prototypes: [client] }) => void Object.assign(client, { toImpl: undefined }),
    'a way that fails': ({ prototypes: [client] }) => void (client.toImpl = () => { throw new Error('gone') }),
    'no calls': ({ client }) => void Object.assign(client, { _callbacks: {} }),
    'no objects of the client side': ({ client }) => void Object.assign(client, { _objects: {} }),
    'no method for a message': ({ prototypes: [client] }) => void Object.assign(client, { dispatch: undefined }),
    'no objects by id': ({ objects }) => void Object.assign(objects, { _dispatcherByGuid: {} }),
    'no method for a new object': ({ prototypes: [, objects] }) => void Object.assign(objects, { sendCreate: undefined }),
    'no object of the main frame': ({ prototypes: [, objects] }) => void (objects.existingDispatcher = () => undefined),
    'an object that does not say that it is gone': ({ main }) => void Object.assign(main, { _disposed: undefined }),
    'an object that can not be taken out': ({ prototypes: [, , object] }) => void Object.assign(object, { _disposeRecursively: undefined }),
    'an object without those below it': ({ main }) => void Object.assign(main, { _dispatchers: undefined }),
    'another text for a parent': ({ texts }) => void (texts.parent = (guid) => `No parent ${guid}`),
    'another text for an object': ({ texts }) => void (texts.object = (guid) => `No object ${guid}`),
    'another text for a child': ({ texts }) => void (texts.child = (guid) => `No child ${guid}`),
    'another text for an answer': ({ texts }) => void (texts.named = (guid) => `No object with guid ${guid}`),
    'a text with another id': ({ texts }) => void (texts.parent = (guid, made) => `Cannot find parent object ${made} below ${guid}`),
    'a method for a message that does not throw': ({ prototypes: [client] }) => void (client.dispatch = () => 'heard'),
    'another order for a new object': ({ prototypes: [, objects] }) => void (objects.sendCreate = function (parent, guid, type) {
      this.onmessage({ guid: (parent as { _guid: string })._guid, method: '__create__', params: { type, guid } as { guid: string } })
    }),
    'a new object that is not announced': ({ prototypes: [, objects] }) => void (objects.sendCreate = () => 'announced'),
  }
  for (const [shape, change] of Object.entries(shapes)) {
    const one = played()
    change(one)
    const before = methodsOf(one)
    assert.equal(fresh.dropLateObjects(one.page), false, shape)
    assert.deepEqual(methodsOf(one), before, shape)
  }
  assert.equal(log().match(WARNING)?.length, 1)
  assert.equal(log().split('\n').length, 2)

  const good = played()
  const before = methodsOf(good)
  assert.equal(fresh.dropLateObjects(good.page), true)
  assert.notDeepEqual(methodsOf(good), before)
  assert.equal(log().split('\n').length, 2)
})

test('a second call changes nothing more and says so without a warning', async (t) => {
  const fresh = await freshModule('second')
  const log = captureLog(t)
  const one = played()
  assert.equal(fresh.dropLateObjects(one.page), true)
  const [methods, counts] = [methodsOf(one), fresh.lateObjects()]
  assert.equal(fresh.dropLateObjects(one.page), true)
  assert.deepEqual(methodsOf(one), methods)
  assert.deepEqual(fresh.lateObjects(), counts)
  assert.equal(log(), '')
})

test('an object below a living one is announced as before', async () => {
  const { page, objects, main, created } = played()
  assert.equal(dropLateObjects(page), true)
  created.length = 0
  const before = lateObjects()
  const initializer = {}
  assert.equal(objects.sendCreate(main, 'JSHandle', 'handle@living', initializer, 'more'), 'announced')
  assert.equal(created.length, 1)
  for (const [n, value] of [objects, main, 'JSHandle', 'handle@living', initializer, 'more'].entries()) assert.equal(created[0]?.[n], value)
  assert.deepEqual(objects.sent.map(({ params }) => params?.guid), ['handle@living'])
  await turn()
  assert.deepEqual(lateObjects(), before)
})

test('an object that something else has disposed first is left alone', async () => {
  const { page, objects, gone, make } = played()
  dropLateObjects(page)
  const one = make(gone, 'handle@disposed')
  one._disposeRecursively(new Error(CLOSED))
  // Also when it can still be found.
  objects._dispatcherByGuid.set('handle@disposed', one)
  await turn()
  assert.equal(one.timesDisposed, 1)
  assert.deepEqual(objects.sent, [])
})

test('a fault while an object is taken out is not thrown', async (t) => {
  const fresh = await freshModule('fault')
  const log = captureLog(t)
  const { page, gone, make, prototypes } = played()
  assert.equal(fresh.dropLateObjects(page), true)
  prototypes[2]._disposeRecursively = () => { throw new Error('gone') }
  make(gone, 'handle@fault-1')
  make(gone, 'handle@fault-2')
  // An error in there would be one outside of any call, which fails the test.
  await turn()
  assert.equal(fresh.lateObjects().leftOut, 2)
  assert.equal(log().match(WARNING)?.length, 1)
  assert.equal(log().split('\n').length, 2)
})

test('a dropped answer ends its call and every other error goes on', (t) => {
  const { page, client, call } = played()
  dropLateObjects(page)
  captureLog(t)
  const dropped = call(1)
  client.dispatch({ id: 1, result: { element: { guid: 'handle@none' } } })
  assert.ok(dropped.ended() instanceof Error)
  assert.equal((dropped.ended() as Error).message, CLOSED)

  const failed = call(2)
  assert.throws(() => client.dispatch({ id: 2, result: { fault: 'expected channel Frame' } }), { message: 'expected channel Frame' })
  assert.equal(failed.ended(), 'waiting')
  assert.throws(() => client.dispatch({ id: 3 }), { message: 'Cannot find command to respond: 3' })
  assert.throws(() => client.dispatch({ guid: 'page@1', method: 'fault' }), { message: 'A listener failed' })

  const good = call(4)
  const result = { element: { guid: 'page@1' } }
  assert.equal(client.dispatch({ id: 4, result }), 'answered')
  assert.equal(good.ended(), result)
})

test('a dropped message without an id touches no call', (t) => {
  const { page, client, call } = played()
  dropLateObjects(page)
  captureLog(t)
  const other = call(1)
  for (const method of ['__create__', '__dispose__', 'close']) client.dispatch({ guid: 'frame@none', method, params: { guid: 'handle@none' } })
  client.dispatch({ guid: 'page@1', method: '__adopt__', params: { guid: 'handle@none' } })
  assert.equal(other.ended(), 'waiting')
  assert.equal(client._callbacks.size, 1)
})

test('the log tells a message about an object that was left out from any other', async (t) => {
  const { page, client, gone, make, call } = played()
  dropLateObjects(page)
  const log = captureLog(t)
  const newest = (): string => log().split('\n').at(-2)?.replace(/^\S+ /, '') ?? ''
  const late = (method: string, kind: string): string => `info a message of the browser library about an object that came too late was dropped method=${method} kind=${kind}`
  const unknown = (method: string, kind: string): string => `warn a message of the browser library about an object that it does not know was dropped method=${method} kind=${kind}`
  const before = lateObjects()

  const request = make(gone, 'request@log-1')
  const response = make(request, 'response@log-2')
  request._dispatchers.set('response@log-2', response)
  response._dispatchers.set('cdp-session@log-3', make(response, 'cdp-session@log-3'))
  await turn()
  call(1)
  client.dispatch({ id: 1, result: { element: { guid: 'request@log-1' } } })
  assert.equal(newest(), late('querySelector', 'request'))
  client.dispatch({ guid: 'request@log-1', method: '__create__', params: { guid: 'response@log-2' } })
  assert.equal(newest(), late('__create__', 'request'))
  // What its constructor made below it came too late as well.
  client.dispatch({ guid: 'response@log-2', method: 'close' })
  assert.equal(newest(), late('close', 'response'))
  client.dispatch({ guid: 'cdp-session@log-3', method: 'close' })
  assert.equal(newest(), late('close', 'cdp-session'))

  client.dispatch({ guid: 'handle@log-4', method: 'close' })
  assert.equal(newest(), unknown('close', 'handle'))
  call(2)
  client.dispatch({ id: 2, result: { element: { guid: 'handle@log-4' } } })
  assert.equal(newest(), unknown('querySelector', 'handle'))
  client.dispatch({ guid: 'log-5', method: 'close' })
  assert.equal(newest(), unknown('close', 'unknown'))

  assert.equal(log().split('\n').length, 8)
  assert.doesNotMatch(log(), /log-\d/)
  const after = lateObjects()
  assert.deepEqual([after.leftOut - before.leftOut, after.late - before.late, after.unknown - before.unknown], [1, 4, 3])
})

test('only the newest 1,000 objects that were left out are known by their ids', async (t) => {
  const { page, client, gone, make } = played()
  dropLateObjects(page)
  captureLog(t)
  for (let n = 0; n <= 1_000; n++) make(gone, `handle@many-${n}`)
  await turn()
  const isKnown = (n: number): boolean => {
    const { late } = lateObjects()
    client.dispatch({ guid: `handle@many-${n}`, method: 'close' })
    return lateObjects().late > late
  }
  assert.deepEqual([0, 1, 1_000].map(isKnown), [false, true, true])
})
