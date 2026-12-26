import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { closeOrFree } from '../../src/browser/lists.ts'

const LIMITS = { lookMs: 20, limitMs: 200 }

/** A close that ends when it is freed, and how often each of the two was called. */
function blocked(): { close: () => Promise<void>; free: () => Promise<void>; calls: string[] } {
  const calls: string[] = []
  const { promise, resolve } = Promise.withResolvers<void>()
  return {
    close: () => {
      calls.push('close')
      return promise
    },
    free: () => {
      calls.push('free')
      resolve()
      return Promise.resolve()
    },
    calls,
  }
}

test('a close that ends at once frees nothing', async () => {
  const { free, calls } = blocked()
  assert.equal(await closeOrFree(() => Promise.resolve(), free, LIMITS), true)
  assert.deepEqual(calls, [])
})

test('a close that is blocked ends once the way is free', async () => {
  const { close, free, calls } = blocked()
  assert.equal(await closeOrFree(close, free, LIMITS), true)
  assert.deepEqual(calls, ['close', 'free'])
})

test('a close that never ends is given up at the limit and freed once', async () => {
  const { close, calls } = blocked()
  const started = performance.now()
  const free = async (): Promise<void> => {
    calls.push('free')
    await sleep(900)
  }
  assert.equal(await closeOrFree(close, free, { lookMs: 20, limitMs: 1_000 }), false)
  const took = performance.now() - started
  assert.deepEqual(calls, ['close', 'free'])
  // The time of the free counts, or it would take 1,900 ms. A timer can end a moment early.
  assert.ok(took > 990 && took < 1_800, String(took))
})

test('a close that fails says so, also while the way is made free', async () => {
  const { free, calls } = blocked()
  await assert.rejects(closeOrFree(() => Promise.reject(new Error('gone')), free, LIMITS), /^Error: gone$/)
  assert.deepEqual(calls, [])

  const { promise, reject } = Promise.withResolvers<void>()
  const freeing = async (): Promise<void> => {
    reject(new Error('gone later'))
    await sleep(20)
  }
  await assert.rejects(closeOrFree(() => promise, freeing, LIMITS), /^Error: gone later$/)
})
