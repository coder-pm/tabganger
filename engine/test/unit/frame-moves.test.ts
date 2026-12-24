import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Frame, Page } from 'patchright'
import { settled, watchMoves } from '../../src/frame-moves.ts'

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
  await settled(frame, () => false)
  assert.equal(asked(), 1)
})

test('a frame whose session never comes is asked anyway after a while', { timeout: 20_000 }, async () => {
  const { frame, asked } = frameWith('something else')
  await settled(frame, () => false)
  assert.ok(asked() > 1)
})

test('a frame of a service whose session never comes is asked anyway after a while', { timeout: 20_000 }, async () => {
  const { frame, asked } = frameWith('something else')
  await settled(frame, () => true)
  assert.ok(asked() > 1)
})

/** A page with this many frames of other sites. The browser writes down what it is told about each session. */
function pageWith(count: number, send: () => Promise<void> = () => Promise.resolve(), ended: Promise<void> = Promise.resolve()) {
  const log: string[] = []
  const events = new EventEmitter()
  const frames: Frame[] = []
  let sessions = 0
  const newCDPSession = (): Promise<object> => {
    const name = `s${++sessions}`
    log.push(`${name} new`)
    return Promise.resolve({
      send: (method: string, { enabled }: { enabled: boolean }) => {
        log.push(`${name} ${method} ${enabled}`)
        return send()
      },
      detach: () => {
        log.push(`${name} detach`)
        return ended
      },
    })
  }
  const page = Object.assign(events, { isClosed: () => false, mainFrame: () => null, frames: () => frames, context: () => ({ newCDPSession }) })
  for (let n = 0; n < count; n++) frames.push({ parentFrame: () => ({}), isDetached: () => false, page: () => page } as unknown as Frame)
  watchMoves(page as unknown as Page)
  const settle = async (): Promise<string[]> => {
    for (const frame of frames) await settled(frame, () => false)
    return log.splice(0)
  }
  return { events, frames, log, settle }
}

const on = (session: string): string => `${session} Emulation.setFocusEmulationEnabled true`

test('a frame keeps one session with the focus emulation until it moves, is gone or its page closes', async () => {
  const { events, frames, log, settle } = pageWith(1)
  assert.deepEqual(await settle(), ['s1 new', on('s1')])
  assert.deepEqual(await settle(), [])
  events.emit('framenavigated', frames[0])
  assert.deepEqual(log.splice(0), ['s1 detach'])
  assert.deepEqual(await settle(), ['s2 new', on('s2')])
  events.emit('framedetached', frames[0])
  events.emit('close')
  assert.deepEqual(log, ['s2 detach'])

  const closing = pageWith(2)
  await closing.settle()
  closing.events.emit('close')
  assert.deepEqual(closing.log.filter((line) => line.endsWith('detach')), ['s1 detach', 's2 detach'])
})

test('a session that comes after its frame has moved on is given back', async () => {
  const { events, frames, log } = pageWith(1)
  const [frame] = frames
  assert.ok(frame)
  const settling = settled(frame, () => false)
  events.emit('framenavigated', frame)
  await settling
  assert.deepEqual(log.toSorted(), ['s1 detach', 's1 new', on('s2'), 's2 new'].toSorted())
})

test('the focus emulation of the next page waits for the end of the session before', async () => {
  const { promise: ended, resolve: end } = Promise.withResolvers<void>()
  const { events, frames, log, settle } = pageWith(1, undefined, ended)
  await settle()
  events.emit('framenavigated', frames[0])
  const settling = settle()
  await setImmediate()
  assert.deepEqual(log, ['s1 detach', 's2 new'])
  end()
  assert.deepEqual(await settling, ['s1 detach', 's2 new', on('s2')])
})

test('the end of one session turns the focus emulation on again for the other frames', async () => {
  const { events, frames, log, settle } = pageWith(2)
  await settle()
  events.emit('framedetached', frames.shift())
  assert.deepEqual(log.splice(0), ['s1 detach'])
  assert.deepEqual(await settle(), [on('s2')])
})

test('a frame on its way to another page gets no focus emulation unless it stays', async () => {
  const { events, frames, settle } = pageWith(1)
  const request = { isNavigationRequest: () => true, frame: () => frames[0] }
  events.emit('request', request)
  assert.deepEqual(await settle(), ['s1 new', 's1 detach'])
  events.emit('requestfailed', request)
  assert.deepEqual(await settle(), ['s2 new', on('s2')])
})

test('a frame of a service is asked for its session once, gives it back and gets no focus emulation', async () => {
  const { events, frames, log } = pageWith(1)
  const [frame] = frames
  assert.ok(frame)
  for (let n = 0; n < 2; n++) await settled(frame, (one) => one === frame)
  assert.deepEqual(log.splice(0), ['s1 new', 's1 detach'])
  // Nothing of it was kept.
  events.emit('framedetached', frame)
  assert.deepEqual(log, [])
})

test('a frame that does not take the focus emulation can be asked anyway', { timeout: 20_000 }, async () => {
  for (const send of [() => Promise.reject(new Error('no')), () => new Promise<void>(() => {})]) {
    assert.deepEqual(await pageWith(1, send).settle(), ['s1 new', on('s1')])
  }
})
