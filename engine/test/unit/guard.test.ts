import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Page } from 'patchright'
import type { EarlyGuard } from '../../src/early-guard.ts'
import { FrameWaits } from '../../src/frame-waits.ts'
import { Guard } from '../../src/guard.ts'
import { SERVICES } from '../helpers/services.ts'
import { waitFor } from '../helpers/wait.ts'

test('a page that does not take the guard at any try rejects with what the library said last', async (t) => {
  let asked = 0
  const evaluate = (): Promise<never> => Promise.reject(new Error(`Execution context was destroyed ${++asked}`))
  const main = { evaluate, isDetached: () => false, parentFrame: () => null, url: () => 'https://example.com/' }
  const context = { newCDPSession: () => Promise.reject(new Error('no session')) }
  const page = Object.assign(new EventEmitter(), { context: () => context, frames: () => [main], isClosed: () => false, mainFrame: () => main }) as unknown as Page
  const early = { ready: () => Promise.resolve() } as unknown as EarlyGuard
  const guard = new Guard({ page, isLeaving: () => false, until: () => 0, waits: new FrameWaits(page.mainFrame()), early, lost: () => {}, since: 0 })
  // Its timer would keep the process alive after a failure.
  t.after(() => guard.end())
  await assert.rejects(guard.arm(), (error: Error) => error.message === `Execution context was destroyed ${asked}`)
  assert.ok(asked >= 3)
})

/** What a made-up frame answers to a function of the page tools. Null for the script that puts them in. */
type Answer = (name: string | null, args: unknown[]) => unknown

/** A guard for a made-up page with this frame and one of a service around it, unless the frame lies in the page itself. */
function guardFrame(t: TestContext, address: string, isInService: boolean, answer: Answer) {
  const page = new EventEmitter()
  const frameAt = (url: string, around: object | null, answer: Answer) => {
    const evaluate = async (_work: unknown, argument?: [string, string, unknown[]]): Promise<unknown> => {
      const value = await answer(argument?.[1] ?? null, argument?.[2] ?? [])
      // `callPage` gets it in an object, so that it can tell an answer from a page without the functions.
      return argument?.[1] === 'disarmService' ? value : { value }
    }
    const $$eval = (): Promise<unknown> => Promise.resolve(answer('$$eval', []))
    return { address: url, evaluate, $$eval, isDetached: () => false, page: () => page, parentFrame: () => around, url(): string { return this.address } }
  }
  const main = frameAt('https://example.com/', null, () => 0)
  const service = frameAt(SERVICES.reCAPTCHA, main, () => 0)
  const frame = frameAt(address, isInService ? service : main, answer)
  const session = { send: () => Promise.resolve({ searchId: '1', resultCount: 0 }), detach: () => Promise.resolve() }
  const newCDPSession = (target: unknown): Promise<unknown> => (target === page ? Promise.resolve(session) : Promise.reject(new Error('This frame does not have a separate CDP session')))
  Object.assign(page, { context: () => ({ newCDPSession }), frames: () => (isInService ? [main, service, frame] : [main, frame]), isClosed: () => false, mainFrame: () => main })
  const early = { ready: () => Promise.resolve() } as unknown as EarlyGuard
  const waits = new FrameWaits((page as unknown as Page).mainFrame())
  const guard = new Guard({ page: page as unknown as Page, isLeaving: () => false, until: () => 0, waits, early, lost: () => {}, since: 0 })
  t.after(() => guard.end())
  return { guard, frame, arrive: () => page.emit('framenavigated', frame) }
}

const BLOB = 'blob:https://www.google.com/'

test('a frame of a service that has another document by the time of the release is released again, also after the end', async (t) => {
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
  const asked: unknown[] = []
  const { guard, frame, arrive } = guardFrame(t, `${BLOB}1`, true, async (name, [call, address]) => {
    if (name !== 'disarmService') return 0
    asked.push([call, address])
    if (asked.length > 1) return true
    await held
    frame.address = `${BLOB}2`
    return false
  })
  arrive()
  await waitFor('the first release', () => asked.length === 1)
  await guard.end()
  letGo()
  await waitFor('the second release', () => asked.length === 2, 2_000)
  assert.deepEqual(asked, [[guard.call, `${BLOB}1`], [guard.call, `${BLOB}2`]])
})

test('the release of a frame is tried again only for another address of a service and not for ever', async (t) => {
  for (const [what, next, tries] of [
    ['another address each time', (n: number) => `${BLOB}${n}`, 3],
    ['the same address', () => `${BLOB}0`, 1],
    ['a page of another site', () => 'https://example.com/inside', 1],
  ] as const) {
    await t.test(what, async (t) => {
      let asked = 0
      const { frame, arrive } = guardFrame(t, `${BLOB}0`, true, (name) => {
        if (name !== 'disarmService') return 0
        frame.address = next(++asked)
        return false
      })
      arrive()
      await waitFor('the release', () => asked > 0)
      await sleep(50)
      assert.equal(asked, tries)
    })
  }
})

test('a frame that goes to a service while the guard is on its way is left alone or released', async (t) => {
  const inside = 'https://example.com/inside'
  for (const [what, moment, fails, expected] of [
    ['a try that fails', 'arm', true, ['arm']],
    ['a try that works', 'arm', false, ['arm', 'disarmService']],
    ['the functions for a search', null, false, ['arm', null]],
    ['a search', '$$eval', false, ['arm', null, '$$eval', 'disarmService']],
  ] as const) {
    await t.test(what, async (t) => {
      const asked: Array<string | null> = []
      const { guard, frame } = guardFrame(t, inside, false, (name, [, address]) => {
        // Before the frame goes to the service, the regular rounds and the first step of the call both ask for it.
        if (name !== 'arm' || !asked.includes('arm') || frame.address !== inside) asked.push(name)
        if (name === 'disarmService') return address === SERVICES.reCAPTCHA
        if (name !== moment) return 0
        frame.address = SERVICES.reCAPTCHA
        if (fails) throw new Error('Execution context was destroyed')
        return 0
      })
      await guard.arm()
      await sleep(50)
      assert.deepEqual(asked, expected)
    })
  }
})

test('a frame that goes to a service in any of the tries that fail is no error', async (t) => {
  for (const [last, expected] of [
    [1, ['arm']],
    [2, ['arm', 'arm']],
    [3, ['arm', 'arm', 'arm', 'disarmService']],
  ] as const) {
    await t.test(`try ${last}`, async (t) => {
      const asked: Array<string | null> = []
      let isFailing = false
      const { guard, frame } = guardFrame(t, 'https://example.com/inside', false, (name) => {
        if (!isFailing) return 0
        asked.push(name)
        if (name !== 'arm') return true
        if (asked.length === last) frame.address = SERVICES.reCAPTCHA
        throw new Error('Execution context was destroyed')
      })
      // The first round is over by then, so that every try that fails is one of the call.
      await sleep(0)
      isFailing = true
      await guard.arm()
      await sleep(50)
      assert.deepEqual(asked, expected)
    })
  }
})

test('the end of a call does not reach a frame that has gone to a service', async (t) => {
  const asked: string[] = []
  const { guard, frame, arrive } = guardFrame(t, 'https://example.com/inside', false, (name) => {
    // The regular rounds ask for the guard again and again.
    if (name !== null && name !== '$$eval' && asked.at(-1) !== name) asked.push(name)
    return name === 'disarmService' ? true : 0
  })
  await guard.arm()
  frame.address = SERVICES.reCAPTCHA
  arrive()
  await waitFor('the release', () => asked.includes('disarmService'))
  await guard.end()
  await sleep(50)
  assert.deepEqual(asked, ['arm', 'disarmService'])
})
