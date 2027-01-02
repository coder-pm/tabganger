import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { constants, inflateSync } from 'node:zlib'
import { within } from '../../src/time.ts'
import { SECTION } from '../site/server.ts'
import { watchCalls } from '../helpers/calls.ts'
import { assertNothingLeft, installed, onPicture, setupCaptures } from '../helpers/capture.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { decodePng } from '../helpers/png.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

// PDF

/** The number of pages and the size of the first in points. */
function pdfFacts(bytes: Buffer): { pages: number; width: number; height: number } {
  const text = bytes.toString('latin1')
  assert.ok(text.startsWith('%PDF-'))
  const [, width, height] = /\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/.exec(text) ?? []
  return { pages: text.match(/\/Type\s*\/Page\b(?!s)/g)?.length ?? 0, width: Number(width), height: Number(height) }
}

test('a PDF has pages of the size asked for, and screen media unless print is asked for', async (t) => {
  const { agent, site, newest, tmpDir } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/long`)
  const pdf = async (fields: object): Promise<Buffer> =>
    (await agent.capture(`/tabs/${id}/capture`, { format: 'pdf', ...fields })).bytes
  const media = (): Promise<unknown> => newest().evaluate(`['screen', 'print'].filter((media) => matchMedia(media).matches)`)

  const screen = await pdf({})
  const a4 = pdfFacts(screen)
  assert.ok(a4.pages > 10, String(a4.pages))
  // 210 by 297 mm.
  assert.ok(Math.abs(a4.width - 595.3) < 1.5 && Math.abs(a4.height - 841.9) < 1.5, JSON.stringify(a4))
  // Lazy content loads for a PDF too.
  assert.equal(await newest().innerText('#late'), 'Seen')
  assert.deepEqual(await media(), ['screen'])

  const print = await pdf({ media: 'print', paper: 'letter' })
  const letter = pdfFacts(print)
  assert.deepEqual([letter.width, letter.height], [612, 792])
  await assertNothingLeft(tmpDir)

  if (!installed('pdftotext', '-v')) {
    assert.match(screen.toString('latin1'), /\/Type\s*\/Font\b/)
    return t.skip('pdftotext is not installed, so the text was not read')
  }
  const textOf = (bytes: Buffer): string => execFileSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' })
  const [onScreen, onPaper] = [textOf(screen), textOf(print)]
  for (let n = 0; n < 40; n++) assert.match(onScreen, new RegExp(`Section ${n}\\b`))
  assert.match(onScreen, /Only on a\s+screen/)
  assert.match(onPaper, /Section 0\b/)
  assert.doesNotMatch(onPaper, /Only on a/)
})

test('a PDF has the backgrounds of the page', async (t) => {
  const { agent, site } = await setupCaptures(t)
  const { bytes } = await agent.capture('/capture', { url: `${site.url}/colours?n=1`, format: 'pdf' })
  let drawn = ''
  for (const { index, 0: start } of bytes.toString('latin1').matchAll(/stream\r?\n/g)) {
    try {
      drawn += inflateSync(bytes.subarray(index + start.length), { finishFlush: constants.Z_SYNC_FLUSH }).toString('latin1')
    } catch {
      // Not every stream is compressed.
    }
  }
  assert.match(drawn, /\b1 0 1 rg\b/, 'the colour of the first square')
})

test('the page gets its media type back after a PDF, also when printing fails', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const page = newest()
  // Nothing in the page tells an emulated screen from a real one, so the calls are watched.
  const emulate = page.emulateMedia.bind(page)
  const calls: unknown[] = []
  page.emulateMedia = (options) => {
    calls.push(options?.media)
    return emulate(options)
  }
  const pdf = page.pdf.bind(page)
  await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })
  assert.deepEqual(calls.splice(0), ['screen', null])
  page.pdf = () => Promise.reject(new Error('secret-marker'))
  const { message } = await agent.fails(500, 'internal', 'POST', `/tabs/${id}/capture`, { body: { format: 'pdf' } })
  assert.ok(!message.includes('secret-marker'))
  assert.deepEqual(calls.splice(0), ['screen', null])
  page.pdf = pdf
  await agent.capture(`/tabs/${id}/capture`, { format: 'pdf', media: 'print' })
  assert.deepEqual(calls, [])
})

/** The computed position and the style attribute of each element of /in-place that stays in place. */
const placesOf = (page: Page): Promise<Record<string, [string, string | null]>> =>
  page.evaluate(`{
    const elements = [...document.querySelectorAll('#bar, #box, #half'), document.getElementById('host').shadowRoot.getElementById('root')]
    Object.fromEntries(elements.map((element) => [element.getAttribute('id'), [getComputedStyle(element).position, element.getAttribute('style')]]))
  }`)

/** What the elements of /in-place are before a capture, and after it. */
const IN_PLACE = {
  bar: ['fixed', 'position: fixed !important;'],
  box: ['fixed', 'color: rgb(0, 0, 255);'],
  half: ['fixed', null],
  root: ['fixed', ''],
}

/** Opens /in-place. Each print adds what the elements are at that moment to `atPrint`, then does what `print` says. */
async function openInPlace(t: TestContext, print?: (page: Page) => Promise<void>, query = '') {
  const all = await setupCaptures(t)
  const { id } = await all.agent.openTab('work', `${all.site.url}/in-place${query}`)
  const page = all.newest()
  assert.deepEqual(await placesOf(page), IN_PLACE)
  const pdf = page.pdf.bind(page)
  const atPrint: string[][] = []
  page.pdf = async (options) => {
    atPrint.push(Object.values(await placesOf(page)).map(([position]) => position))
    await print?.(page)
    return pdf(options)
  }
  return { ...all, id, page, atPrint }
}

test('a PDF prints an element that stays in place once', async (t) => {
  const { agent, id, page, atPrint } = await openInPlace(t)
  const { bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })
  assert.deepEqual(atPrint, [['absolute', 'absolute', 'absolute', 'absolute']])
  assert.deepEqual(await placesOf(page), IN_PLACE)

  if (!installed('pdftotext', '-v')) return t.diagnostic('pdftotext is not installed, so the text was not read')
  const text = execFileSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' })
  assert.ok(pdfFacts(bytes).pages > 1)
  for (const mark of ['BARMARK', 'BOXMARK', 'HALFMARK', 'ROOTMARK']) assert.equal(text.split(mark).length - 1, 1, mark)
})

/** Opens /in-place with these panels. Each print adds what their position is at that moment to `parked`. */
async function openParked(t: TestContext, ids: string[]) {
  const parked: unknown[] = []
  const look = async (page: Page): Promise<void> => {
    parked.push(await page.evaluate(`[...document.querySelectorAll('.parked')].map((element) => [element.id, getComputedStyle(element).position])`))
  }
  const all = await openInPlace(t, look, `?${ids.map((id) => `parked=${id}`).join('&')}`)
  const stylesOf = (): Promise<unknown> => all.page.evaluate(`[...document.querySelectorAll('.parked')].map((element) => element.getAttribute('style'))`)
  return { ...all, parked, stylesOf }
}

/** These panels are not changed for a PDF, and the PDF has the pages of one without any element that stays in place. */
async function assertKept(t: TestContext, ids: string[], direction: 'ltr' | 'rtl'): Promise<void> {
  const { agent, id, page, atPrint, parked, stylesOf } = await openParked(t, ids)
  await page.evaluate(`document.documentElement.dir = '${direction}'`)
  const pagesOf = async (): Promise<number> => pdfFacts((await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })).bytes).pages
  const pages = await pagesOf()
  assert.deepEqual(parked, [ids.map((id) => [id, 'fixed'])])
  assert.deepEqual(atPrint, [['absolute', 'absolute', 'absolute', 'absolute']])
  assert.deepEqual(await placesOf(page), IN_PLACE)
  assert.deepEqual(await stylesOf(), ids.map(() => null))

  // A page that is wider than the paper is printed smaller, on fewer pages.
  await page.evaluate(`document.head.insertAdjacentHTML('beforeend', '<style>#bar, #box, #half, #host, .parked { display: none !important }</style>')`)
  assert.equal(pages, await pagesOf())
}

test('an element that would make the document wider keeps its place for a PDF', (t) => assertKept(t, ['right', 'moved', 'half-out', 'menu'], 'ltr'))

// The page can not scroll to these sides, so its width does not show them.
test('an element at the left of the window keeps its place for a PDF', (t) => assertKept(t, ['left', 'moved-left'], 'ltr'))

test('an element at the right of the window of a page written from right to left keeps its place for a PDF', (t) => assertKept(t, ['right', 'moved'], 'rtl'))

test('an element above or below the window is taken out of its place for a PDF', async (t) => {
  // The third has no width and stands at the left edge. Its text shows, so it is no element beside the window.
  const { agent, id, parked, stylesOf } = await openParked(t, ['above', 'below', 'thin'])
  await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })
  assert.deepEqual(parked, [[['above', 'absolute'], ['below', 'absolute'], ['thin', 'absolute']]])
  // Nothing has read the attribute since the change, unlike in the other tests.
  assert.deepEqual(await stylesOf(), [null, null, null])
})

test('a bar whose content sticks out of the window by a few pixels is taken out of its place for a PDF', async (t) => {
  const { agent, id, parked, stylesOf } = await openParked(t, ['bar-out'])
  const { bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })
  assert.deepEqual(parked, [[['bar-out', 'absolute']]])
  assert.deepEqual(await stylesOf(), [null])

  if (!installed('pdftotext', '-v')) return t.diagnostic('pdftotext is not installed, so the text was not read')
  const text = execFileSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' })
  assert.ok(pdfFacts(bytes).pages > 1)
  assert.equal(text.split('PARKMARK').length - 1, 1)
})

test('a PDF with print media leaves the elements that stay in place as they are', async (t) => {
  const { agent, id, page, atPrint } = await openInPlace(t)
  await agent.capture(`/tabs/${id}/capture`, { format: 'pdf', media: 'print' })
  assert.deepEqual(atPrint, [['fixed', 'fixed', 'fixed', 'fixed']])
  assert.deepEqual(await placesOf(page), IN_PLACE)
})

test('the elements that stay in place get their styles back when printing fails', async (t) => {
  const { agent, id, page, atPrint } = await openInPlace(t, () => Promise.reject(new Error('secret-marker')))
  const { message } = await agent.fails(500, 'internal', 'POST', `/tabs/${id}/capture`, { body: { format: 'pdf' } })
  assert.ok(!message.includes('secret-marker'))
  assert.deepEqual(atPrint, [['absolute', 'absolute', 'absolute', 'absolute']])
  assert.deepEqual(await placesOf(page), IN_PLACE)
})

test('a PDF is given out when the styles of its page can not be put back', async (t) => {
  const { agent, id, page, atPrint } = await openInPlace(t)
  const evaluate = page.evaluateHandle.bind(page) as (script: string) => Promise<{ evaluate: unknown }>
  page.evaluateHandle = (async (script: string) => {
    const handle = await evaluate(script)
    if ((await placesOf(page)).bar?.[0] === 'absolute') handle.evaluate = () => Promise.reject(new Error('secret-marker'))
    return handle
  }) as typeof page.evaluateHandle
  const { bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'pdf' })
  assert.ok(pdfFacts(bytes).pages > 1)
  assert.equal(atPrint.length, 1)
  assert.equal((await placesOf(page)).bar?.[0], 'absolute', 'the styles were not put back')
})

test('the elements that stay in place get their styles back when the client disconnects before the print', async (t) => {
  const { agent, id, page, atPrint } = await openInPlace(t)
  const client = new AbortController()
  const evaluate = page.evaluateHandle.bind(page) as (script: string) => Promise<never>
  // The page has changed its elements, and the engine does not have the answer yet.
  page.evaluateHandle = (async (script: string) => {
    const handle = await evaluate(script)
    if ((await placesOf(page)).bar?.[0] === 'absolute') {
      client.abort()
      await sleep(200)
    }
    return handle
  }) as typeof page.evaluateHandle
  await assert.rejects(agent.call('POST', `/tabs/${id}/capture`, { body: { format: 'pdf' }, signal: client.signal }), { name: 'AbortError' })
  await waitFor('the styles', async () => (await placesOf(page)).bar?.[0] === 'fixed')
  assert.deepEqual(await placesOf(page), IN_PLACE)
  assert.deepEqual(atPrint, [])
})

test('a page with elements that stay in place that leaves during the print gives page_changed', async (t) => {
  const { agent, site, id, page, atPrint, tmpDir } = await openInPlace(t, async (page) => void (await page.goto(new URL('/', page.url()).href)))
  const { tabId } = await agent.fails(409, 'page_changed', 'POST', `/tabs/${id}/capture`, { body: { format: 'pdf' } })
  assert.equal(tabId, id)
  assert.equal(atPrint.length, 1)
  assert.equal(page.url(), `${site.url}/`)
  await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  await assertNothingLeft(tmpDir)
})

// Files

test('save writes a private copy whose name has nothing of the page in it', async (t) => {
  const { agent, site, profileId, captureDir, tmpDir } = await setupCaptures(t)
  const url = `${site.url}/long?n=3&title=secret-marker`
  const files: string[] = []
  for (const format of ['png', 'pdf']) {
    const before = Math.floor(Date.now() / 1_000) * 1_000
    const { headers, bytes } = await agent.capture('/capture', { url, format, save: true })
    const file = decodeURIComponent(headers.get('x-tabganger-file') ?? '')
    files.push(file)
    assert.equal(dirname(file), captureDir)
    const name = new RegExp(`^(\\d{4}-\\d\\d-\\d\\d)T(\\d\\d)-(\\d\\d)-(\\d\\d)Z_${profileId}_[a-z2-7]{6}\\.${format}$`)
    const [, day, hours, minutes, seconds] = name.exec(basename(file)) ?? []
    const time = Date.parse(`${day}T${hours}:${minutes}:${seconds}Z`)
    assert.ok(time >= before && time <= Date.now(), file)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.ok(readFileSync(file).equals(bytes))
  }
  assert.equal(statSync(captureDir).mode & 0o777, 0o700)
  await agent.capture('/capture', { url, format: 'png', save: false })
  assert.deepEqual(readdirSync(captureDir).sort(), files.map((file) => basename(file)).sort())
  await assertNothingLeft(tmpDir)
})

test('the path of a saved file is percent-encoded', async (t) => {
  const captureDir = join(tempDir(t), 'Zdjęcia 100% #1')
  const { agent, site } = await setupCaptures(t, { captureDir })
  const { headers } = await agent.capture('/capture', { url: `${site.url}/`, format: 'pdf', save: true })
  const value = headers.get('x-tabganger-file') ?? ''
  assert.match(value, /^[\x21-\x7e]+$/)
  assert.deepEqual(readdirSync(captureDir), [basename(decodeURIComponent(value))])
  assert.equal(dirname(decodeURIComponent(value)), captureDir)
})

test('a client that disconnects stops the capture and leaves no file', async (t) => {
  const { agent, site, captureDir, tmpDir, engine, profileId, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/long?n=60`)
  let slices = 0
  onPicture(newest(), (request, take) => {
    slices++
    return take(request)
  })
  const body = { format: 'png', save: true }
  const client = new AbortController()
  const calling = agent.call('POST', `/tabs/${id}/capture`, { body, signal: client.signal })
  await waitFor('the first slice', () => slices > 1)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  // The tab is free at once and no more slices are taken.
  assert.equal((await agent.navigate(id, `${site.url}/`, { timeoutMs: 10_000 })).title, 'Home')
  assert.ok(slices < 5, String(slices))
  assert.deepEqual(readdirSync(captureDir), [])
  await assertNothingLeft(tmpDir)

  // In the call that opens its own tab, the tab goes too.
  const other = new AbortController()
  const opening = agent.call('POST', '/capture', { body: { ...body, url: `${site.url}/long?n=60` }, signal: other.signal })
  await waitFor('the page', () => newest().url().includes('/long'))
  other.abort()
  await assert.rejects(opening, { name: 'AbortError' })
  await waitFor('the tab to close', () => engine.context(profileId).pages().length === 2, 5_000)
  assert.deepEqual(readdirSync(captureDir), [])
  await assertNothingLeft(tmpDir)
})

test('a client that disconnects when the capture is ready leaves no file', async (t) => {
  const { agent, site, tmpDir, captureDir, engine, profileId } = await setupCaptures(t)
  await agent.openTab('work', `${site.url}/`)
  for (const save of [false, true]) {
    const client = new AbortController()
    let closed = false
    engine.context(profileId).once('page', (page) => {
      const close = page.close.bind(page)
      page.close = async () => {
        client.abort()
        await sleep(100)
        await close()
        closed = true
      }
    })
    const body = { url: `${site.url}/`, format: 'png', save }
    await assert.rejects(agent.call('POST', '/capture', { body, signal: client.signal }), { name: 'AbortError' })
    await waitFor('the tab to close', () => closed)
    await assertNothingLeft(tmpDir)
  }
  // The engine removes the file that it was writing after the call has ended. Nothing tells when.
  await waitFor('the capture folder to be empty', () => readdirSync(captureDir).length === 0)
})

test('a client that disconnects during the download leaves no file open', async (t) => {
  const { agent, site, tmpDir } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  await assertNothingLeft(tmpDir)
  const response = await fetch(`http://127.0.0.1:${agent.port}/v1/tabs/${id}/capture`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'png' }),
  })
  assert.equal(response.status, 200)
  await response.body?.cancel()
  await assertNothingLeft(tmpDir)
})

// Login, profiles and failures

test('a capture behind a login keeps its tab, which works after the login', async (t) => {
  const { agent, site, newest, tmpDir } = await setupCaptures(t)
  const body = { url: `${site.url}/account`, format: 'png' }
  const { tabId } = await agent.fails(409, 'login_required', 'POST', '/capture', { body })
  assert.ok(tabId)
  assert.deepEqual((await agent.tabs('work')).map(({ id }) => id), [tabId])
  await assertNothingLeft(tmpDir)

  const login = newest()
  await login.fill('[name=username]', 'a@example.com')
  await login.click('button')
  await login.waitForURL(`${site.url}/account`)
  assert.ok(decodePng((await agent.capture(`/tabs/${tabId}/capture`, { format: 'png' })).bytes).height > 0)
  // The profile is logged in now. The call opens and closes a tab of its own.
  await agent.capture('/capture', body)
  assert.deepEqual((await agent.tabs('work')).map(({ id }) => id), [tabId])
})

test('allowLogin captures the login page', async (t) => {
  const { agent, site } = await setupCaptures(t)
  await agent.capture('/capture', { url: `${site.url}/account`, format: 'pdf', allowLogin: true, challengeTimeoutMs: 0 })
  assert.deepEqual(await agent.tabs('work'), [])
})

test('any other failure closes the tab of the call', async (t) => {
  const { agent, site, tmpDir, engine, profileId } = await setupCaptures(t)
  const fails = async (status: number, code: string, path: string, fields: object = {}): Promise<void> => {
    const body = { url: site.url + path, format: 'png', ...fields }
    assert.equal((await agent.fails(status, code, 'POST', '/capture', { body })).tabId, undefined)
    assert.deepEqual(await agent.tabs('work'), [])
    assert.equal(engine.context(profileId).pages().length, 1)
  }
  await agent.capture('/capture', { url: `${site.url}/`, format: 'png' })
  await fails(502, 'navigation_failed', '/files/report.txt')
  await fails(504, 'timeout', '/never', { timeoutMs: 1_000 })
  await fails(504, 'timeout', '/loop?ms=100', { timeoutMs: 2_000 })
  await assertNothingLeft(tmpDir)
})

test('the profile of a capture is the one named or the default one', async (t) => {
  const { agent, engine, site, profileId } = await setupCaptures(t)
  const other = await engine.create('lab-a')
  const nameIn = async (fields: object): Promise<string> => {
    const { headers } = await agent.capture('/capture', { url: `${site.url}/`, format: 'pdf', save: true, ...fields })
    return decodeURIComponent(headers.get('x-tabganger-file') ?? '')
  }
  assert.ok((await nameIn({})).includes(profileId))
  assert.ok((await nameIn({ profile: 'LAB-A' })).includes(other))
  assert.ok((await nameIn({ profile: other })).includes(other))
})

// Jobs

test('a capture of a page whose script loops gives 504 and closes the tab', async (t) => {
  const { agent, site, tmpDir, newest } = await setupCaptures(t)
  for (const format of ['png', 'pdf']) {
    const { id } = await agent.openTab('work', `${site.url}/loop?ms=300`)
    await waitFor('the page to hang', async () => !(await within(newest().evaluate('1'), 500)))
    const started = Date.now()
    const body = { format, timeoutMs: 1_000 }
    assert.equal((await agent.fails(504, 'timeout', 'POST', `/tabs/${id}/capture`, { body })).tabId, undefined)
    assert.ok(Date.now() - started < 4_000)
    await agent.fails(404, 'tab_not_found', 'POST', `/tabs/${id}/capture`, { body })
  }
  await assertNothingLeft(tmpDir)
})

test('a capture and a navigation on one tab run one after another', async (t) => {
  const { agent, site } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const order: string[] = []
  const capture = (name: string): Promise<number> =>
    agent.capture(`/tabs/${id}/capture`, { format: 'png' }).then(({ bytes }) => {
      order.push(name)
      return bytes.readUInt32BE(20)
    })
  // Calls on one tab run in the order in which they reach the engine.
  const calls = watchCalls(t)
  const before = capture('home')
  await waitFor('the first capture', () => calls().length === 1)
  const moving = agent.navigate(id, `${site.url}/long?n=20`).then(() => order.push('navigate'))
  await waitFor('the navigation', () => calls().length === 2)
  const after = capture('long')
  await moving
  assert.ok((await before) < 20 * SECTION)
  assert.equal((await after) % (20 * SECTION), 0)
  assert.deepEqual(order, ['home', 'navigate', 'long'])
})
