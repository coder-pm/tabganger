import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Frame, Page } from 'patchright'
import { isMoving, settled, watchMoves } from '../../src/frame-moves.ts'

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

/** In these tests every address of the host "check" is one of a service. */
const isService = (frame: Frame, address = frame.url()): boolean => URL.parse(address)?.hostname.split('.')[0] === 'check'

const frameOf = (page: unknown, url: string): Frame => ({ parentFrame: () => ({ parentFrame: () => null, url: () => 'https://page.example/' }), isDetached: () => false, page: () => page, url: () => url }) as unknown as Frame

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
  for (let n = 0; n < count; n++) frames.push(frameOf(page, `https://site${n}.example/`))
  watchMoves(page as unknown as Page, isService)
  const settle = async (): Promise<string[]> => {
    for (const frame of frames) await settled(frame, isService)
    return log.splice(0)
  }
  /** Adds a frame that is at this address. */
  const add = (url: string): Frame => {
    frames.push(frameOf(page, url))
    return frames.at(-1) as Frame
  }
  return { events, frames, log, settle, add }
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
  const request = { isNavigationRequest: () => true, frame: () => frames[0], url: () => 'https://site0.example/next' }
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

const request = (frame: Frame, url: string): object => ({ isNavigationRequest: () => true, frame: () => frame, url: () => url })

test('the frames of the site of a service keep no session from its request until it is gone', async () => {
  const { events, frames, log, settle, add } = pageWith(0)
  const [same, other] = [add('https://maps.shared.example/'), add('https://box.elsewhere.test/')]
  assert.deepEqual(await settle(), ['s1 new', on('s1'), 's2 new', on('s2')])

  const service = add('')
  events.emit('request', request(service, 'https://shared.example/redirect'))
  assert.deepEqual(log, [])
  events.emit('request', request(service, 'https://check.shared.example/'))
  assert.deepEqual(log.splice(0), ['s1 detach'])
  // It is not there yet and its page starts at any moment.
  await settled(same, isService)
  await settled(other, isService)
  assert.deepEqual(log.splice(0).toSorted(), [on('s2'), 's3 detach', 's3 new'].toSorted())

  Object.assign(service, { url: () => 'https://check.shared.example/' })
  events.emit('framenavigated', service)
  await settled(same, isService)
  assert.deepEqual(log.splice(0), ['s4 new', 's4 detach'])

  frames.pop()
  events.emit('framedetached', service)
  assert.deepEqual(await settle(), ['s5 new', on('s5')])
})

test('a frame on its way to a service still is when its page changes only its own address', async () => {
  const { events, log, settle, add } = pageWith(0)
  const same = add('https://maps.shared.example/')
  await settle()
  const moving = add('https://page.example/')
  const coming = request(moving, 'https://check.shared.example/')
  events.emit('request', coming)
  assert.deepEqual(log.splice(0), ['s1 detach'])
  Object.assign(moving, { url: () => 'https://page.example/#x' })
  events.emit('framenavigated', moving)
  assert.equal(isMoving(moving), true)
  await settled(same, isService)
  assert.deepEqual(log.splice(0), ['s2 new', 's2 detach'])
  // The service never comes.
  events.emit('requestfailed', coming)
  assert.equal(isMoving(moving), false)
  await settled(same, isService)
  assert.deepEqual(log.splice(0), ['s3 new', on('s3')])
})

test('a frame has arrived also when the address of its request has no hash', () => {
  const { events, add } = pageWith(0)
  const frame = add('https://page.example/')
  events.emit('request', request(frame, 'https://next.example/'))
  Object.assign(frame, { url: () => 'https://next.example/#part' })
  events.emit('framenavigated', frame)
  assert.equal(isMoving(frame), false)
})

test('a service that comes without a request takes the sessions of its site too', async () => {
  const { events, log, settle, add } = pageWith(0)
  add('https://maps.shared.example/')
  await settle()
  events.emit('framenavigated', add('https://check.shared.example/'))
  assert.deepEqual(log, ['s1 detach'])
})

test('a frame without a host counts as one of the site around it', async () => {
  const { events, frames, log, settle, add } = pageWith(0)
  const around = add('https://maps.shared.example/')
  const inner = add('about:srcdoc')
  Object.assign(inner, { parentFrame: () => around })
  frames.shift()
  assert.deepEqual(await settle(), ['s1 new', on('s1')])
  events.emit('request', request(add(''), 'https://check.shared.example/'))
  assert.deepEqual(log, ['s1 detach'])
})

test('a frame that does not take the focus emulation can be asked anyway', { timeout: 20_000 }, async () => {
  for (const send of [() => Promise.reject(new Error('no')), () => new Promise<void>(() => {})]) {
    assert.deepEqual(await pageWith(1, send).settle(), ['s1 new', on('s1')])
  }
})
