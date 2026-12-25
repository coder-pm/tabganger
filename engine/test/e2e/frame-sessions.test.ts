import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keptFrameSessions } from '../../src/browser/frame-sessions.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** Without a window the order of events that this waits for has taken up to 16 seconds. */
const ORDER_LIMIT_MS = 90_000

/** Sends its frame to another site and back again and again. */
const RESTLESS = given(`<h1>Restless</h1><form><input id="text" aria-label="Text"></form><iframe id="frame"></iframe><script>
  let n = 0
  const move = () => {
    n++
    document.getElementById('frame').src = 'http://' + (n % 2 ? 'localhost' : '127.0.0.1') + ':' + location.port + '/?' + n
    setTimeout(move, [0, 5, 20, 60, 150][n % 5])
  }
  move()
</script>`)

for (const headless of [false, true]) {
  test(`a tab works while a frame moves between two sites without a pause, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown: unknown[] = []
    const note = (error: unknown): void => void thrown.push(error)
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      process.on(event, note)
      onCleanup(t, () => void process.off(event, note))
    }
    const before = keptFrameSessions()
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open(RESTLESS)
    await waitFor('three ends of a session with a newer one', () => thrown.length > 0 || keptFrameSessions() - before >= 3, ORDER_LIMIT_MS)
    assert.deepEqual(thrown, [])

    assert.match((await acting.content()).snapshot, /Restless/)
    await acting.act([{ type: 'type', selector: '#text', text: 'Hello' }])
    assert.equal(await page.inputValue('#text'), 'Hello')
    const second = await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
    const plain = await acting.agent.call('GET', `/tabs/${second.id}/content`)
    assert.equal(plain.status, 200, JSON.stringify(plain.body))
    assert.match((plain.body as { snapshot: string }).snapshot, /Home/)

    const other = acting.site.url.replace('127.0.0.1', 'localhost') + given('<p>Text of the other site</p>')
    await acting.agent.navigate(acting.tabId, acting.site.url + given(`<h1>Calm</h1><iframe src="${other}"></iframe>`))
    // The answer to the call does not wait for the frame.
    const snapshot = await waitFor('the text of the frame', async () => {
      const content = await acting.content()
      return content.snapshot.includes('Text of the other site') ? content.snapshot : null
    })
    assert.match(snapshot, /Calm/)
    assert.deepEqual(thrown, [])
  })
}
