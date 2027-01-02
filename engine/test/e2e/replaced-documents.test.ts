import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from 'patchright'
import { onReplacedDocument, replacedDocuments } from '../../src/browser/replaced-documents.ts'
import type { Limits } from '../../src/limits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** A text with tags in a script of a page. */
const inScript = (text: string): string => JSON.stringify(text).replaceAll('<', '\\u003c')
const scripted = (html: string, script: string): string => `${html}<script>const by = (id) => document.getElementById(id); ${script}</script>`
/**
 * The script that replaces the document of its window without a navigation. The browser makes the new one from the
 * value of the address.
 */
const becomes = (html: string): string =>
  `location.href = 'javascript:' + encodeURIComponent(${inScript(JSON.stringify(`<!doctype html><html lang="en"><title>New</title><body>${html}</body></html>`))})`
const inFrame = (html: string, site = ''): string => given(`<p>Top</p><iframe width="600" height="400" src="${site}${given(html)}"></iframe>`)
const click = (selector: string): object => ({ type: 'click', selector })
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { submitMs: 500, ...limits })
const otherSite = ({ site }: Acting): string => site.url.replace('127.0.0.1', 'localhost')

function frameIn(page: Page): Frame {
  const frame = page.frames()[1]
  assert.ok(frame)
  return frame
}

/** Runs the work and waits until this many documents have come without a navigation. Returns how the library heard of them. */
async function replacing(work: () => Promise<unknown>, times = 1): Promise<{ told: number; forgotten: number }> {
  const before = replacedDocuments()
  const since = (): { told: number; forgotten: number } => {
    const { told, forgotten } = replacedDocuments()
    return { told: told - before.told, forgotten: forgotten - before.forgotten }
  }
  await work()
  await waitFor('the new document', () => since().told + since().forgotten >= times, 5_000)
  return since()
}

/** Replaces the document of the page or frame from outside. So the new text is in no address. */
const replace = (place: Page | Frame, html: string): Promise<unknown> => replacing(() => place.evaluate(`void setTimeout(() => { ${becomes(html)} })`))

test('the news of a replaced document comes between the events of the library for that document', async (t) => {
  // The engine gets its news with one `setImmediate` after the library was told, as the client part of the library gets
  // its events. When this test turns red, the library hands over its events in another way and that `setImmediate` no
  // longer keeps the order.
  const acting = await start(t)
  const last = scripted('<p>Last</p>', `document.addEventListener('DOMContentLoaded', () => setTimeout(() => { document.title = 'Done' }))`)
  const middle = scripted('<p>Middle</p>', `document.addEventListener('DOMContentLoaded', () => { ${becomes(last)} })`)
  const page = await acting.open('/')
  const order: string[] = []
  page.on('framenavigated', () => void order.push('navigated'))
  page.on('domcontentloaded', () => void order.push('content'))
  t.after(onReplacedDocument(page, { came: () => void order.push('news'), parsed: () => void order.push('content by the engine') }))
  const { told } = await replacing(() => page.evaluate(`void setTimeout(() => { ${becomes(middle)} })`), 2)
  await waitFor('the content of the last document', () => order.filter((one) => one === 'content').length === 2, 5_000)
  assert.equal(told, 2)
  assert.deepEqual(order, ['navigated', 'news', 'content', 'navigated', 'news', 'content'])
})

test('a page or frame that replaces its document without a navigation can be read', async (t) => {
  const acting = await start(t)
  for (const [place, path] of [['the page', given('<p>Old</p>')], ['a frame', inFrame('<p>Old</p>')], ['a frame of another site', inFrame('<p>Old</p>', otherSite(acting))]] as const) {
    const page = await acting.openNext(path)
    assert.match((await acting.content()).snapshot, /Old/, place)
    await replace(page.frames().at(-1) ?? page, '<p>Zebra</p>')
    const { snapshot } = await acting.content()
    assert.match(snapshot, /: Zebra/, place)
    assert.doesNotMatch(snapshot, /: Old/, place)
  }
})

test('a page or frame that writes itself anew keeps its refs', async (t) => {
  const acting = await start(t)
  const html = '<button id="b" type="button">Old</button>'
  for (const path of [given(html), inFrame(html)]) {
    const page = await acting.openNext(path)
    const ref = await acting.ref('button', 'Old')
    const before = replacedDocuments()
    const frame = page.frames().at(-1) ?? page
    await frame.evaluate(`{ const b = document.getElementById('b'); document.open(); document.write('<p>Written</p>'); document.body.append(b); document.close() }`)
    await waitFor('the written text', async () => (await acting.content()).snapshot.includes('Written'))
    await acting.act([{ type: 'click', ref }])
    // The browser has taken every listener away with the old content, so the focus shows the click.
    assert.equal(await frame.evaluate('document.activeElement.id'), 'b')
    assert.deepEqual(replacedDocuments(), before)
  }
})

test('a tab arrives at a page while the one before replaces itself', async (t) => {
  const acting = await start(t)
  const url = `${acting.site.url}/slow?ms=1500`
  const arrives = async (): Promise<void> => {
    const { status, body } = await acting.agent.call('POST', `/tabs/${acting.tabId}/navigate`, { body: { url } })
    assert.equal(status, 200, JSON.stringify(body))
    assert.match((await acting.content()).text, /^Slow/)
  }
  await t.test('after the request for the page', async () => {
    const page = await acting.open(given('<p>Old</p>'))
    await page.evaluate(`void setTimeout(() => { ${becomes('<p>New</p>')} }, 300)`)
    assert.deepEqual(await replacing(arrives), { told: 0, forgotten: 1 })
  })
  await t.test('before the request for the page', async () => {
    const page = await acting.openNext(given('<p>Old</p>'))
    const goto = page.goto.bind(page)
    // The engine has begun its navigation and the library has not heard of a request.
    page.goto = async (...args) => {
      assert.deepEqual(await replace(page, '<p>New</p>'), { told: 0, forgotten: 1 })
      return goto(...args)
    }
    await arrives()
  })
})

test('the call after a page has replaced itself on a way that ends without a page does not wait for its content', async (t) => {
  // Until the way ends the library takes a new document for the end of it. So the library is not told of the document
  // and sends no event for its content.
  const late = createServer((_request, response) => void setTimeout(() => response.writeHead(204).end(), 2_000))
  await new Promise<void>((resolve) => void late.listen(0, '127.0.0.1', resolve))
  t.after(() => void late.close())
  const { port } = late.address() as AddressInfo
  const acting = await start(t)
  const before = replacedDocuments()
  await acting.open(given(scripted('<p>Old</p>', `setTimeout(() => { location.href = 'http://127.0.0.1:${port}/' }, 20); setTimeout(() => { ${becomes('<p>Zebra</p>')} }, 1200)`)))
  // The way begins before the call, so the call knows of no page that is coming.
  await sleep(300)
  await acting.act([{ type: 'wait', ms: 2_600 }])
  const { told, forgotten } = replacedDocuments()
  assert.deepEqual([told - before.told, forgotten - before.forgotten], [0, 1])
  // A call that waits for the content of the page takes more than 5 seconds.
  const { status, body } = await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [{ type: 'wait', ms: 10 }], timeoutMs: 3_000 } })
  assert.equal(status, 200, JSON.stringify(body))
  assert.match((await acting.content()).snapshot, /: Zebra/)
})

/** Sends the tab to a page with an image that never answers. The client goes away while the page still loads. */
async function leaveDuringLoad(acting: Acting, html: string): Promise<void> {
  await acting.openNext(given('<p>Start</p>'))
  const client = new AbortController()
  // The image comes last, so the refs of what is before it have the numbers that they have in a page without it.
  const body = { url: acting.site.url + given(`${html}<img src="/silent">`) }
  const before = acting.site.asked.length
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/navigate`, { body, signal: client.signal })
  const left = assert.rejects(call, { name: 'AbortError' })
  await waitFor('the page that still loads', () => acting.site.asked.slice(before).includes('/silent'), 5_000)
  client.abort()
  await left
}

test('an old ref fails after a page has replaced itself in a load that the client of the navigate has left', async (t) => {
  const acting = await start(t)
  await leaveDuringLoad(acting, '<button type="button">Cancel</button>')
  const ref = await acting.ref('button', 'Cancel')
  const { page } = acting
  const before = replacedDocuments()
  await replace(page, `<button type="button" onclick="document.title = 'Deleted'">Delete</button>`)
  await acting.ref('button', 'Delete')
  await acting.fails(404, 'element_not_found', [{ type: 'click', ref }])
  assert.equal(await page.title(), 'New')
  assert.equal(replacedDocuments().told - before.told, 1)
})

test('an old ref fails after a page has replaced itself in a load that a navigate left because of a challenge', async (t) => {
  const acting = await start(t)
  await acting.openNext(given('<p>Start</p>'))
  const url = acting.site.url + given('<button type="button">Cancel</button><div id="px-captcha" style="width:300px;height:100px">Press and hold</div><img src="/silent">')
  await acting.agent.fails(409, 'challenge_required', 'POST', `/tabs/${acting.tabId}/navigate`, { body: { url, challengeTimeoutMs: 0 } })
  const { page } = acting
  await page.evaluate(`document.getElementById('px-captcha').remove()`)
  const ref = await acting.ref('button', 'Cancel')
  const before = replacedDocuments()
  await replace(page, `<button type="button" onclick="document.title = 'Deleted'">Delete</button>`)
  await acting.ref('button', 'Delete')
  await acting.fails(404, 'element_not_found', [{ type: 'click', ref }])
  assert.equal(await page.title(), 'New')
  assert.equal(replacedDocuments().told - before.told, 1)
})

test('a navigate waits for the content of a document that replaced a challenge page after it had loaded', async (t) => {
  // The next look at the page comes while the script of the new document is still on its way. The first look comes
  // late, so that the challenge page has loaded before it.
  const acting = await start(t, { challengeGraceMs: 50, challengeLookMs: 5_000 })
  const page = await acting.open(given('<p>Start</p>'))
  const url = acting.site.url + given('<div id="px-captcha" style="width:300px;height:100px">Press and hold</div>')
  const call = acting.agent.navigate(acting.tabId, url, { challengeTimeoutMs: 40_000 })
  await waitFor('the wait for the user', () => acting.engine.state.attention.length > 0, 5_000)
  const before = replacedDocuments()
  await replace(page, '<p>Zebra</p><script src="/slow?ms=7000"></script><p>Last</p>')
  await call
  assert.match((await acting.content()).snapshot, /: Last/)
  assert.equal(replacedDocuments().told - before.told, 1)
})

test('a frame that replaces its document while it loads again is in the content', async (t) => {
  const acting = await start(t)
  const page = await acting.open(inFrame('<p>Old</p>'))
  await acting.content()
  const how = await replacing(() => frameIn(page).evaluate(`location.href = '/slow?ms=5000'; void setTimeout(() => { ${becomes('<p>Zebra</p>')} }, 300)`))
  assert.deepEqual(how, { told: 0, forgotten: 1 })
  assert.match((await acting.content()).snapshot, /: Zebra/)
})

test('a frame inside of a replaced document is in the content', async (t) => {
  const acting = await start(t)
  const page = await acting.open(given('<p>Old</p>'))
  await acting.content()
  await replace(page, `<p>Zebra</p><iframe src="${acting.site.url}${given(`<p id="p"></p><script>document.getElementById('p').textContent = 'Nes' + 'ted'</script>`)}"></iframe>`)
  await waitFor('the inner frame', () => page.frames().length === 2)
  await frameIn(page).waitForSelector('#p:not(:empty)')
  const { snapshot } = await acting.content()
  for (const text of [/: Zebra/, /: Nested/]) assert.match(snapshot, text)
})

const sending = (ms: number): string => scripted('<form id="f" method="post" action="/posted"><input name="a" value="1"></form>', ms === 0 ? `by('f').requestSubmit()` : `setTimeout(() => by('f').requestSubmit(), ${ms})`)

test('the user is asked about a form that a replaced document sends at once', async (t) => {
  const acting = await start(t)
  const path = given(scripted('<button id="go" type="button">Go</button>', `by('go').onclick = () => { ${becomes(sending(0))} }`))
  await acting.open(path)
  const refused = acting.fails(403, 'approval_denied', [click('#go')])
  await acting.answer(await acting.question(), false)
  await refused
  await sleep(300)
  assert.deepEqual(acting.site.posts, [])

  await acting.openNext(path)
  const allowed = acting.act([click('#go')])
  const question = await acting.question(1)
  assert.deepEqual(acting.site.posts, [])
  await acting.answer(question, true)
  assert.equal((await allowed).results[0]?.submitted, true)
  await waitFor('the post', () => acting.site.posts.length === 1)
  assert.equal(acting.questions.length, 2)
})

test('the user is asked about a form of a document that replaced the page in a load that the client of the navigate has left', async (t) => {
  const acting = await start(t)
  // The form is sent long after the document has come, because its content is slow.
  const next = `<script src="/slow?ms=900"></script>${sending(250)}`
  await leaveDuringLoad(acting, scripted('<button id="go" type="button">Go</button>', `by('go').onclick = () => { ${becomes(next)} }`))
  const refused = async (): Promise<void> => acting.answer(await acting.question(), false)
  await Promise.all([acting.fails(403, 'approval_denied', [click('#go')]), refused()])
  await sleep(300)
  assert.deepEqual(acting.site.posts, [])
})

test('a replaced document that comes late in a call sends no form without an answer of the user', async (t) => {
  // The document comes 2 seconds after the click and its form 2 seconds later. The guard stays for 3 seconds.
  const acting = await start(t, { submitMs: 3_000 })
  await acting.open(given(scripted('<button id="go" type="button">Go</button>', `by('go').onclick = () => setTimeout(() => { ${becomes(sending(2_000))} }, 2000)`)))
  let isOver = false
  const refusing = (async () => {
    for (let n = 0; !isOver; await sleep(20)) if (acting.questions[n]) await acting.answer(acting.questions[n++]!, false)
  })()
  try {
    await replacing(() => acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click('#go')] } }))
    await sleep(2_500)
  } finally {
    isOver = true
  }
  await refusing
  assert.deepEqual(acting.site.posts, [])
})

test('a capture ends when the page replaces its document', async (t) => {
  const acting = await start(t)
  await acting.open(given(scripted('<p>Old</p>', `addEventListener('beforeprint', () => { ${becomes('<p>New</p>')} })`)))
  await replacing(() => acting.agent.fails(409, 'page_changed', 'POST', `/tabs/${acting.tabId}/capture`, { body: { format: 'pdf' } }))
})

test('a text does not go on into the document that replaces the one of a frame that loads again', async (t) => {
  const acting = await start(t)
  const next = scripted('<input id="u" aria-label="Other">', `by('u').focus()`)
  const page = await acting.open(
    inFrame(scripted('<input id="t" aria-label="Text">', `by('t').oninput = ({ target }) => { if (target.value.length === 10) location.href = '/slow?ms=8000'; if (target.value.length === 20) { ${becomes(next)} } }`)),
  )
  const ref = await acting.ref('textbox', 'Text')
  const how = await replacing(() => acting.fails(409, 'page_changed', [{ type: 'type', ref, text: 'abcdefghij'.repeat(20) }]))
  assert.deepEqual(how, { told: 0, forgotten: 1 })
  // One key can be on its way when the document changes.
  const typed = await frameIn(page).inputValue('#u')
  assert.ok(typed.length <= 1, typed)
})

test('an ordinary navigation does not count as a replaced document', async (t) => {
  const acting = await start(t)
  const before = replacedDocuments()
  const page = await acting.open(inFrame('<p>Old</p>'))
  await acting.agent.navigate(acting.tabId, acting.site.url + inFrame('<p>Other</p>', otherSite(acting)))
  await page.goBack()
  const third = acting.site.url + given('<p>Third</p>')
  await page.evaluate(`document.querySelector('iframe').src = ${JSON.stringify(third)}`)
  await waitFor('the page in the frame', () => page.frames().some((frame) => frame.url() === third))
  await page.reload()
  await acting.content()
  assert.deepEqual(replacedDocuments(), before)
})

test('the library tells of a replaced document once', async (t) => {
  const acting = await start(t)
  for (const path of [given('<p>Old</p>'), inFrame('<p>Old</p>')]) {
    const page = await acting.openNext(path)
    const frame = page.frames().at(-1)
    const moved: Frame[] = []
    page.on('framenavigated', (one) => void moved.push(one))
    await replace(frame ?? page, '<p>New</p>')
    await sleep(300)
    assert.deepEqual(moved.map((one) => one === frame), [true])
  }
})
