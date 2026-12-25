import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page } from 'patchright'
import { registerIdentity, sendReadHints, sentUserAgents, windowIdentity } from '../../src/browser/identity.ts'
import { captureLog } from '../helpers/log.ts'

const WINDOW = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36'
const HEADLESS = WINDOW.replace('Chrome/', 'HeadlessChrome/')
const same = {
  brands: [{ brand: 'Chromium', version: '161' }],
  fullVersionList: [{ brand: 'Chromium', version: '161.0.8219.4' }],
  platform: 'Linux',
  // Empty on Linux.
  platformVersion: '',
  architecture: 'arm',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
  formFactors: ['Desktop'],
}
const hints = { ...same, uaFullVersion: '161.0.8219.4' }

test('the identity is what the browser says with the name it has in a window', () => {
  const identity = { userAgent: WINDOW, userAgentMetadata: { ...same, fullVersion: '161.0.8219.4' } }
  assert.deepEqual(windowIdentity(HEADLESS, hints), identity)
  assert.deepEqual(windowIdentity(WINDOW, hints), identity)
})

test('there is no identity when the browser did not say everything', () => {
  assert.equal(windowIdentity(HEADLESS, null), null)
  for (const userAgent of [null, undefined, '', 1]) assert.equal(windowIdentity(userAgent, hints), null)
  for (const name of Object.keys(hints)) {
    for (const wrong of [undefined, null, 1, [1], [{ brand: 'Chromium' }]]) assert.equal(windowIdentity(HEADLESS, { ...hints, [name]: wrong }), null, `${name}: ${JSON.stringify(wrong)}`)
  }
})

const OVERRIDE = 'Emulation.setUserAgentOverride'

/** A page with the private objects of the browser library behind it. Each has a class of its own. */
function played() {
  const calls: Array<{ self: unknown; args: unknown[] }> = []
  class PlayedSession {
    send(...args: unknown[]): string {
      calls.push({ self: this, args })
      return `answer ${calls.length}`
    }
  }
  const client = new PlayedSession()
  const delegate = { _mainFrameSession: { _client: client } }
  const page = { _connection: { toImpl: (one: unknown) => (one === page ? { delegate } : undefined) } }
  return { page: page as unknown as Page, session: new PlayedSession(), client, calls, prototype: PlayedSession.prototype }
}

/** An identity that the module knows, with a user agent of its own. */
function known(userAgent: string) {
  const identity = windowIdentity(userAgent, hints)
  assert.ok(identity)
  registerIdentity(identity)
  return identity
}

test('the message with a known user agent carries the hints that were read', () => {
  const { page, session, calls } = played()
  const first = known('first')
  const second = known('second')
  second.userAgentMetadata.architecture = 'x86'
  assert.equal(sendReadHints(page), true)
  const before = sentUserAgents()
  const params = { userAgent: 'first', acceptLanguage: undefined, userAgentMetadata: { architecture: 'made up' } }
  assert.equal(session.send(OVERRIDE, params, 'more'), 'answer 1')
  session.send(OVERRIDE, { userAgent: 'second' })
  assert.equal(calls[0]?.self, session)
  assert.deepEqual(calls[0]?.args, [OVERRIDE, { userAgent: 'first', acceptLanguage: undefined, userAgentMetadata: first.userAgentMetadata }, 'more'])
  assert.deepEqual(calls[1]?.args, [OVERRIDE, { userAgent: 'second', userAgentMetadata: second.userAgentMetadata }])
  // The object of the library stays as it was.
  assert.deepEqual(params.userAgentMetadata, { architecture: 'made up' })
  assert.equal(sentUserAgents() - before, 2)
})

test('every other message passes unchanged', () => {
  const { page, session, client, calls } = played()
  known('known')
  sendReadHints(page)
  const before = sentUserAgents()
  const messages: unknown[][] = [
    ['Page.navigate', { userAgent: 'known', userAgentMetadata: 'other' }],
    ['Page.enable'],
    [OVERRIDE, { userAgent: 'unknown', userAgentMetadata: { architecture: 'x86' } }],
    [OVERRIDE, { userAgent: '' }],
    [OVERRIDE, {}],
    [OVERRIDE, null],
    [OVERRIDE],
    [],
  ]
  for (const [n, args] of messages.entries()) {
    const self = n % 2 === 0 ? session : client
    const copy = structuredClone(args)
    assert.equal(self.send(...args), `answer ${n + 1}`)
    assert.equal(calls[n]?.self, self)
    assert.equal(calls[n]?.args.length, args.length)
    // The same objects with the same content.
    for (const [m, arg] of args.entries()) assert.equal(calls[n]?.args[m], arg)
    assert.deepEqual(args, copy)
  }
  // Only one of them sends a user agent.
  assert.equal(sentUserAgents() - before, 1)
})

test('a second call changes the library no further', () => {
  const { page, prototype } = played()
  const now = (): unknown => Object.getOwnPropertyDescriptor(prototype, 'send')?.value
  const original = now()
  assert.equal(sendReadHints(page), true)
  const first = now()
  assert.notEqual(first, original)
  assert.equal(sendReadHints(page), true)
  assert.equal(now(), first)
})

test('a library of another shape keeps its messages and there is one warning', (t) => {
  const log = captureLog(t)
  const behind = (impl: unknown): object => ({ _connection: { toImpl: () => impl } })
  const send = (): void => {}
  const client = (prototype: object, own: object = {}): object => behind({ delegate: { _mainFrameSession: { _client: Object.assign(Object.create(prototype) as object, own) } } })
  const text = { send: 'text' }
  const covered = { send }
  const others: object[] = [
    {},
    { _connection: {} },
    { _connection: { toImpl: () => { throw new Error('gone') } } },
    behind(undefined),
    behind({}),
    behind({ delegate: {} }),
    behind({ delegate: { _mainFrameSession: {} } }),
    client({}),
    client(text),
    client(covered, { send: () => {} }),
  ]
  for (const [n, page] of others.entries()) assert.equal(sendReadHints(page as unknown as Page), false, `shape ${n}`)
  assert.deepEqual([text.send, covered.send], ['text', send])
  assert.equal(log().match(/ warn the browser library is not as expected, pages see the user agent of a window and empty detailed hints\n/g)?.length, 1)
  assert.equal(log().split('\n').length, 2)
  // The same objects with nothing missing are taken.
  assert.equal(sendReadHints(client({ send }) as unknown as Page), true)
})
