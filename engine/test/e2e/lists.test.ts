import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { Frame } from 'patchright'
import { closeLists } from '../../src/browser/lists.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const SELECT = '<select id="list" aria-label="List"><option>One</option><option>Two</option></select>'
const PICKER = `${SELECT}<button id="open" onclick="document.getElementById('list').showPicker()">Open</button>`

const openLists = (frame: Frame | Page, tree = 'document'): Promise<number> => frame.evaluate<number>(`${tree}.querySelectorAll('select:open').length`)
/** What the document saw when it had this many open lists, for the message of a failure. */
const seen = (frame: Frame | Page, open: number): Promise<string> =>
  frame.evaluate<string>(`'open lists ${open}, focus ' + document.hasFocus() + ', ' + document.visibilityState`)
const contextOf = (acting: Acting): ReturnType<Page['context']> => acting.engine.context(acting.profileId)

/** The address of the same test site under another name, so that the browser gives its frames a process of their own. */
const foreign = (acting: Acting, html: string): string => acting.site.url.replace('127.0.0.1', 'localhost') + given(html)

async function otherFrame(page: Page): Promise<Frame> {
  const frame = await waitFor('the frame of another site', () => page.frames().find((one) => one.url().startsWith('http://localhost')))
  await frame.waitForLoadState()
  return frame
}

/**
 * An agent whose lists stay open until the test is done with them. On Linux the window of another browser on the
 * same screen takes a list away, for example one of another test file. A browser without a window is not affected.
 */
async function startAlone(t: TestContext): Promise<Acting> {
  const acting = await startActing(t)
  if (process.platform === 'linux') await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless: true })
  return acting
}

async function openByClick(acting: Acting): Promise<Page> {
  const page = await acting.open(given(SELECT))
  await acting.act([click('#list')])
  const open = await openLists(page)
  assert.equal(open, 1, await seen(page, open))
  return page
}

async function openByPage(acting: Acting): Promise<Page> {
  const page = await acting.open(given(PICKER))
  await acting.act([click('#open')])
  const open = await openLists(page)
  assert.equal(open, 1, await seen(page, open))
  return page
}

async function openInFrame(acting: Acting): Promise<Frame> {
  const page = await acting.open(given(`<iframe width="400" height="200" src="${foreign(acting, SELECT)}"></iframe>`))
  const frame = await otherFrame(page)
  await acting.act([{ type: 'click', ref: await acting.ref('combobox', 'List') }])
  const open = await openLists(frame)
  assert.equal(open, 1, await seen(frame, open))
  return frame
}

/**
 * Two tabs, one of them with an open list. Without a window only the tab in front opens a list and a new tab takes it
 * away, so the list is in the newer one. With a window each tab of an agent has a window of its own, and macOS opens
 * a list only in the window that the browser has as its main one, which is the older one.
 */
async function openBesideOther(acting: Acting): Promise<{ page: Page; other: string }> {
  if (process.platform === 'linux') {
    await acting.open('/')
    const other = acting.tabId
    return { page: await openByClick(acting), other }
  }
  const page = await openByClick(acting)
  const list = acting.tabId
  await acting.open('/')
  const other = acting.tabId
  acting.tabId = list
  const open = await openLists(page)
  assert.equal(open, 1, await seen(page, open))
  return { page, other }
}

async function closes(acting: Acting, tabId: string): Promise<void> {
  const answer = await acting.agent.call('DELETE', `/tabs/${tabId}`)
  assert.equal(answer.status, 204, JSON.stringify(answer.body))
}

test('a list that a click opened is taken away', async (t) => {
  const acting = await startAlone(t)
  const page = await openByClick(acting)
  assert.equal(await closeLists(contextOf(acting)), 1)
  assert.equal(await openLists(page), 0)
})

test('a list that the page opened is taken away and the focus stays where it was', async (t) => {
  const acting = await startAlone(t)
  const page = await openByPage(acting)
  assert.equal(await page.evaluate('document.activeElement.id'), 'open')
  assert.equal(await closeLists(contextOf(acting)), 1)
  assert.equal(await openLists(page), 0)
  assert.equal(await page.evaluate('document.activeElement.id'), 'open')
})

test('a list in a frame of another site is taken away', async (t) => {
  const acting = await startAlone(t)
  const frame = await openInFrame(acting)
  assert.equal(await closeLists(contextOf(acting)), 1)
  assert.equal(await openLists(frame), 0)
})

test('a list in an open shadow root is taken away', async (t) => {
  const acting = await startAlone(t)
  const page = await acting.open(given(`<div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '${SELECT}'</script>`))
  await acting.act([{ type: 'click', ref: await acting.ref('combobox', 'List') }])
  const root = `document.getElementById('host').shadowRoot`
  const open = await openLists(page, root)
  assert.equal(open, 1, await seen(page, open))
  assert.equal(await closeLists(contextOf(acting)), 1)
  assert.equal(await openLists(page, root), 0)
})

test('a list in one of two tabs is taken away', async (t) => {
  const acting = await startAlone(t)
  const { page } = await openBesideOther(acting)
  assert.equal(await closeLists(contextOf(acting)), 1)
  assert.equal(await openLists(page), 0)
})

test('a page without a list and a frame that hangs are no failure and take no longer than the limit', async (t) => {
  const acting = await startAlone(t)
  const page = await acting.open(given(`<p>No list</p><iframe src="${foreign(acting, '<p>Loop</p>')}"></iframe>`))
  const frame = await otherFrame(page)
  await frame.evaluate('void setTimeout(() => { for (;;); }, 0)')
  const started = performance.now()
  assert.equal(await closeLists(contextOf(acting)), 0)
  assert.ok(performance.now() - started < 3_000)
})

// On Linux the list is drawn by the browser and blocks nothing. These fail only on macOS when lists stay open.
test('a tab with the list of a select closes', async (t) => {
  const acting = await startAlone(t)
  for (const [what, open] of [['a click', openByClick], ['the page', openByPage], ['a click in a frame', openInFrame]] as const) {
    await t.test(`opened by ${what}`, async () => {
      await open(acting)
      await closes(acting, acting.tabId)
    })
  }
})

test('a tab closes while another one has the list of a select', async (t) => {
  const acting = await startAlone(t)
  const { other } = await openBesideOther(acting)
  await closes(acting, other)
  await closes(acting, acting.tabId)
})
