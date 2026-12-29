import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserType } from 'patchright'
import { startQuietly } from '../../src/browser/quiet-start.ts'
import { captureLog } from '../helpers/log.ts'

const FIRST_TAB = ['Target.createTarget', { url: 'about:blank', newWindow: true, background: true }]

/** What the library gives its method for a start with these arguments. */
const start = (...args: string[]): object => ({ persistent: {}, originalLaunchOptions: { args } })

/** A browser type with the private objects of the browser library behind it. */
function played(browser: unknown = undefined) {
  const sent: unknown[][] = []
  const calls: Array<{ self: unknown; args: unknown[] }> = []
  const answer = browser ?? { _session: { send: (...args: unknown[]) => Promise.resolve(void sent.push(args)) } }
  const launcher: { connectToTransport: (...args: unknown[]) => Promise<unknown> } = {
    connectToTransport(...args) {
      calls.push({ self: this, args })
      return Promise.resolve(answer)
    },
  }
  const chromium = { _connection: { toImpl: (one: unknown) => (one === chromium ? launcher : undefined) } }
  return { chromium: chromium as unknown as BrowserType, launcher, browser: answer, calls, sent }
}

test('a browser that starts without its first window gets a tab in the background', async () => {
  const { chromium, launcher, browser, calls, sent } = played()
  assert.equal(startQuietly(chromium), true)
  const options = start('--a', '--no-startup-window')
  assert.equal(await launcher.connectToTransport('transport', options, 'more'), browser)
  assert.deepEqual(sent, [FIRST_TAB])
  // The library's own method got everything as it was.
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.self, launcher)
  assert.deepEqual(calls[0]?.args, ['transport', options, 'more'])
  assert.equal(calls[0]?.args[1], options)
})

test('every other start is left alone', async () => {
  const { chromium, launcher, browser, sent } = played()
  startQuietly(chromium)
  for (const options of [start(), start('--no-startup-window=1'), { originalLaunchOptions: {} }, {}, undefined]) {
    assert.equal(await launcher.connectToTransport('transport', options), browser)
  }
  assert.deepEqual(sent, [])
})

test('a second call changes the library no further', async () => {
  const { chromium, launcher, sent } = played()
  const original = launcher.connectToTransport
  assert.equal(startQuietly(chromium), true)
  const first = launcher.connectToTransport
  assert.notEqual(first, original)
  assert.equal(startQuietly(chromium), true)
  assert.equal(launcher.connectToTransport, first)
  await launcher.connectToTransport('transport', start('--no-startup-window'))
  assert.equal(sent.length, 1)
})

test('a start whose first tab can not be made fails', async () => {
  const options = start('--no-startup-window')
  const refuses = played({ _session: { send: () => Promise.reject(new Error('refused')) } })
  startQuietly(refuses.chromium)
  await assert.rejects(refuses.launcher.connectToTransport('transport', options), /^Error: refused$/)
  for (const browser of [{}, { _session: {} }, { _session: { send: 'text' } }]) {
    const { chromium, launcher } = played(browser)
    startQuietly(chromium)
    await assert.rejects(launcher.connectToTransport('transport', options), /no connection to the browser/)
    assert.equal(await launcher.connectToTransport('transport', start()), browser)
  }
})

test('a library of another shape is left as it is with one warning', (t) => {
  const log = captureLog(t)
  const text = { connectToTransport: 'text' }
  const others: object[] = [
    {},
    { _connection: {} },
    { _connection: { toImpl: () => { throw new Error('gone') } } },
    { _connection: { toImpl: () => undefined } },
    { _connection: { toImpl: () => ({}) } },
    { _connection: { toImpl: () => text } },
  ]
  for (const [n, chromium] of others.entries()) assert.equal(startQuietly(chromium as unknown as BrowserType), false, `shape ${n}`)
  assert.deepEqual(text, { connectToTransport: 'text' })
  assert.equal(log().match(/ warn the browser library is not as expected, a browser that starts comes to the front\n/g)?.length, 1)
  assert.equal(log().split('\n').length, 2)
  // The same objects with nothing missing are taken.
  assert.equal(startQuietly(played().chromium), true)
})
