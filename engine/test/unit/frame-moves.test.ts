import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Frame } from 'patchright'
import { settled } from '../../src/frame-moves.ts'

/** A frame inside of a page whose browser answers the question for its session with this error. */
function frameWith(message: string): { frame: Frame; asked: () => number } {
  let asked = 0
  const page = {
    isClosed: () => false,
    context: () => ({
      newCDPSession: () => {
        asked++
        return Promise.reject(new Error(message))
      },
    }),
  }
  const frame = { parentFrame: () => ({}), isDetached: () => false, page: () => page }
  return { frame: frame as unknown as Frame, asked: () => asked }
}

test('a frame that is a part of the session around it can be asked at once', async () => {
  const { frame, asked } = frameWith('This frame does not have a separate CDP session, it is a part of the parent frame')
  await settled(frame)
  assert.equal(asked(), 1)
})

test('a frame whose session never comes is asked anyway after a while', { timeout: 20_000 }, async () => {
  const { frame, asked } = frameWith('something else')
  await settled(frame)
  assert.ok(asked() > 1)
})
