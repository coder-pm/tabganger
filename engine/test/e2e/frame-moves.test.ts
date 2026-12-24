import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { given } from '../site/server.ts'

const OTHER = 'https://other.example/box'
const click = (selector: string): object => ({ type: 'click', selector })
const wait = (ms: number): object => ({ type: 'wait', ms })

/** The test answers for another site, so that nothing goes out. */
async function start(t: TestContext): Promise<Acting> {
  const acting = await startActing(t)
  await acting.open('/')
  await acting.engine.context(acting.profileId).route(`${OTHER}**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Box</p>' }))
  return acting
}

test('a frame that comes back from another site to the one of its page keeps its guard', async (t) => {
  const acting = await start(t)
  const own = given(`<p>Own</p><form id="f" method="post" action="/posted"><input name="a" value="v"></form>`)
  const page = await acting.open(given(`<iframe id="frame" src="${OTHER}"></iframe><button id="go">Go</button>`))
  await page.evaluate(`document.getElementById('go').onclick = () => { const frame = document.getElementById('frame'); frame.src = frame.src.startsWith(${JSON.stringify(OTHER)}) ? ${JSON.stringify(own)} : ${JSON.stringify(OTHER)} }`)
  // Every second click brings it back.
  for (let n = 0; n < 40; n++) await acting.act([click('#go'), wait(150)])
  assert.match((await acting.content()).snapshot, /Box/)
  await acting.act([click('#go'), wait(300)])
  assert.match((await acting.content()).snapshot, /Own/)

  const denied = acting.fails(403, 'approval_denied', [wait(1_000)])
  await page.frames()[1]?.evaluate(`setTimeout(() => document.getElementById('f').requestSubmit(), 300)`)
  await acting.answer(await acting.question(), false)
  await denied
  assert.deepEqual(acting.site.posts, [])
})

test('no action goes on beside a frame that can not be reached', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given('<h1>Page</h1><iframe src="/"></iframe><button id="go" onclick="document.body.dataset.count = 1">Go</button>'))
  const frame = page.frames()[1]
  assert.ok(frame)
  const broken = t.mock.method(frame, 'evaluate', () => Promise.reject(new Error('Target page, context or browser has been closed')))
  const { message } = await acting.fails(409, 'frame_unreachable', [click('#go')])
  assert.match(message, /navigate/)
  assert.equal(await page.getAttribute('body', 'data-count'), null)
  // Reading the page still works.
  assert.match((await acting.content()).snapshot, /Page/)
  await acting.agent.capture(`/tabs/${acting.tabId}/capture`, { format: 'png' })
  broken.mock.restore()
  await acting.act([click('#go')])
})
