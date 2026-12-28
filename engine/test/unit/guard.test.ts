import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { Page } from 'patchright'
import type { EarlyGuard } from '../../src/early-guard.ts'
import { FrameWaits } from '../../src/frame-waits.ts'
import { Guard } from '../../src/guard.ts'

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
