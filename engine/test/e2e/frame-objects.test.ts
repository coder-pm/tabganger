import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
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
