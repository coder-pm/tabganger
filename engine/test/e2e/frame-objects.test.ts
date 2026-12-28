import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { goneFrameObjects } from '../../src/browser/frame-objects.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** In place of the 10,000 of the library, for which a page needs more than half a minute. */
const LIMIT = 200

/**
 * Returns what sets the limit of the library for the objects of each kind. The test ends with its own. Only
 * after the engine has started: the library reads the folder of its browsers when it is loaded, and the engine
 * names that folder before it loads the library.
 */
function limitObjects(t: TestContext): (limit?: number) => void {
  const { resolve } = createRequire(import.meta.url)
  const { server } = createRequire(resolve('patchright'))('patchright-core/lib/coreBundle') as { server: { setMaxDispatchersForTest(limit?: number): void } }
  onCleanup(t, () => server.setMaxDispatchersForTest())
  return (limit) => server.setMaxDispatchersForTest(limit)
}

for (const place of ['the same profile', 'another profile']) {
  test(`a frame of a quiet tab lives on while a page of ${place} makes very many`, async (t) => {
    const acting = await startActing(t)
    const setLimit = limitObjects(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless: true })
    const inner = given(`<p>Quiet text</p><button onclick="document.querySelector('p').textContent = 'Clicked text'">Inside</button>`)
    await acting.open(given(`<h1>Quiet</h1><iframe src="${inner}"></iframe>`))
    assert.match((await acting.content()).snapshot, /Quiet text/)

    const profileId = place === 'another profile' ? await acting.engine.create('busy') : acting.profileId
    await acting.engine.ok({ type: 'profiles.update', profileId, headless: true })
    await acting.agent.openTab(profileId, acting.site.url + given('<h1>Busy</h1>'))
    const busy = acting.engine.context(profileId).pages().at(-1)
    assert.ok(busy)
    const before = goneFrameObjects()
    setLimit(LIMIT)
    let seen = 0
    busy.on('framedetached', () => seen++)
    await busy.evaluate(`for (let n = 0; n < ${3 * LIMIT}; n++) document.body.appendChild(document.createElement('iframe')).remove()`)
    await waitFor('the end of all frames', () => seen === 3 * LIMIT)
    setLimit()

    assert.match((await acting.content()).snapshot, /Quiet text/)
    await acting.act([{ type: 'click', ref: await acting.ref('button', 'Inside') }])
    assert.match((await acting.content()).snapshot, /Clicked text/)
    assert.ok(goneFrameObjects() - before >= LIMIT, 'the objects of the frames that are gone were thrown away')
  })
}

/** How many frames the page shows at a time. */
const SHOWN = 30
const READING_MS = 12_000

test('calls that are under way on frames that go do not disturb the engine', async (t) => {
  const thrown: unknown[] = []
  const note = (error: unknown): void => void thrown.push(error)
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, note)
    onCleanup(t, () => void process.off(event, note))
  }
  const acting = await startActing(t)
  const setLimit = limitObjects(t)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless: true })
  const page = await acting.open(given(`<h1>Changing</h1><script>
    let until = 0
    const add = (text) => {
      const frame = document.createElement('iframe')
      if (text) frame.srcdoc = text
      return document.body.appendChild(frame)
    }
    const change = () => {
      if (Date.now() >= until) return
      const shown = [...document.querySelectorAll('iframe')]
      for (const frame of shown.slice(0, Math.max(0, shown.length - ${SHOWN}))) frame.remove()
      for (let n = 0; n < 100; n++) add().remove()
      add('<button>Inside</button>')
      setTimeout(change, 25)
    }
    // The page stops by itself. A read takes longer the longer the page changes, so one that the test waits
    // for before it ends the changes may never come back.
    document.addEventListener('begin', () => {
      until = Date.now() + ${READING_MS}
      change()
    })
  </script>`))
  const before = goneFrameObjects()
  setLimit(LIMIT)
  await page.evaluate(`document.dispatchEvent(new Event('begin'))`)
  const end = Date.now() + READING_MS
  const isReading = (): boolean => thrown.length === 0 && Date.now() < end
  // The engine asks for the element of each frame once in a call. Asking all the time beside it makes the fault come
  // up more often, mostly on a machine that is not busy. The unit tests are what guards the rule.
  const asking = (async () => {
    while (isReading()) {
      for (const frame of page.frames().slice(1)) void frame.frameElement().then((element) => element.dispose()).catch(() => {})
      await sleep(20)
    }
  })()
  // A page that changes all the time may get another answer than its text. Only the errors outside a call count.
  while (isReading()) await acting.agent.call('GET', `/tabs/${acting.tabId}/content`)
  await asking
  assert.deepEqual(thrown, [])
  assert.ok(goneFrameObjects() - before >= LIMIT, 'the objects of the frames that are gone were thrown away')

  assert.match((await acting.content()).snapshot, /Changing/)
  assert.deepEqual(thrown, [])
})
