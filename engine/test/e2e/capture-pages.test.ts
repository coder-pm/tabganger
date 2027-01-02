import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { replacedDocuments } from '../../src/browser/replaced-documents.ts'
import { BLOCK, given, MARKS, SECTION, sectionColour } from '../site/server.ts'
import type { CaptureSetup } from '../helpers/capture.ts'
import { setEnvironment, tempDir } from '../helpers/cleanup.ts'
import { assertColour, assertNothingLeft, checkBlocks, checkLongPage, isSlice, measureColours, onPicture, setupCaptures, windowOf } from '../helpers/capture.ts'
import type { Pixels } from '../helpers/png.ts'
import { decodePng, pixel } from '../helpers/png.ts'
import { waitFor } from '../helpers/wait.ts'

// Pages that get in the way of a capture: they hold the wheel, react to the mouse or go away.

async function captureTall({ agent, site }: CaptureSetup, extra: string, fields: object = {}): Promise<Pixels> {
  const { bytes } = await agent.capture('/capture', { url: `${site.url}/tall?with=${extra}`, format: 'png', ...fields })
  return decodePng(bytes)
}

/** Shows the menu under the mouse. It gets the wheel only when the browser has drawn it. */
const SHOW_MENU = `new Promise((resolve) => {
  document.getElementById('menu').hidden = false
  requestAnimationFrame(() => requestAnimationFrame(resolve))
})`

test('a box, a menu or a frame that takes the wheel does not stop the scrolling and is put back', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { scale, height } = await windowOf(newest())
  const seen = (image: Pixels): void =>
    assertColour(pixel(image, 50 * scale, 7_050 * scale), MARKS.seen, onScreen, 'the block at the end')

  const boxed = await agent.openTab('work', `${site.url}/tall?with=box`)
  const box = decodePng((await agent.capture(`/tabs/${boxed.id}/capture`, { format: 'png' })).bytes)
  seen(box)
  assert.equal(await newest().getAttribute('#box', 'title'), null, 'the box has never moved')
  assertColour(pixel(box, 300 * scale, 90 * scale), sectionColour(3), onScreen, 'the first row of the box')
  assertColour(pixel(box, 300 * scale, 300 * scale), sectionColour(2), onScreen)

  const { id } = await agent.openTab('work', `${site.url}/tall?with=menu`)
  // The menu opens under the mouse after the engine has chosen its place.
  const page = newest()
  const wheel = page.mouse.wheel.bind(page.mouse)
  page.mouse.wheel = async (x, y) => {
    await page.evaluate(SHOW_MENU)
    await wheel(x, y)
  }
  const menu = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)
  seen(menu)
  assert.ok(Number(await page.getAttribute('#menu', 'title')) > 0, 'the wheel has turned the menu')
  assert.equal(await page.evaluate(`document.getElementById('menu').scrollTop`), 0)
  assertColour(pixel(menu, 300 * scale, 250 * scale), sectionColour(3), onScreen, 'the first row of the menu')
  assert.ok(height > 500)

  seen(await captureTall(all, 'frame'))
})

test('a capture does not change the field with the focus', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const across = 'position:fixed;left:0;width:100%'
  const cases: Array<[string, boolean]> = [
    // Where the wheel would be turned first.
    [`<input id="n" type="number" value="5" style="${across};top:40%;height:20%">`, true],
    [`<input id="n" type="date" value="2026-01-05" style="${across};top:40%;height:20%">`, true],
    // There is no other place, so the page is scrolled without the wheel.
    [`<input id="n" type="number" value="5" style="${across};top:0;height:100%">`, false],
  ]
  for (const [field, isTurned] of cases) {
    const body = `${field}<div style="height:9000px"></div><script>let wheels = 0; addEventListener('wheel', () => { document.body.title = ++wheels }, { passive: false }); addEventListener('scroll', () => { document.body.lang = Math.max(document.body.lang, scrollY) })</script>`
    const { id } = await agent.openTab('work', site.url + given(body))
    const page = newest()
    await page.focus('#n')
    const before = await page.inputValue('#n')
    await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
    assert.equal(await page.inputValue('#n'), before, field)
    assert.equal(await page.evaluate(`document.activeElement.id`), 'n')
    assert.equal(Number(await page.getAttribute('body', 'title')) > 0, isTurned, field)
    assert.ok(Number(await page.getAttribute('body', 'lang')) > 7_000, 'the page was scrolled')
  }
})

test('a page that holds its place for two steps is still scrolled to its end', async (t) => {
  const all = await setupCaptures(t)
  const onScreen = await measureColours(all)
  const { scale } = await windowOf(all.newest())
  assertColour(pixel(await captureTall(all, 'intro'), 50 * scale, 7_050 * scale), MARKS.seen, onScreen)
})

test('the scrolling and the wait at the end stop after their time', async (t) => {
  // Without the first limit the page never ends, without the second one its image never comes.
  const { agent, site } = await setupCaptures(t, { limits: { lazyMs: 1_500, lazySteps: 100_000, settleMs: 1_000, maxCaptureHeight: 1_000 } })
  for (const path of ['/long?n=4&more=100000', '/tall?with=waiting']) {
    const started = Date.now()
    await agent.capture('/capture', { url: site.url + path, format: 'png', timeoutMs: 15_000 })
    assert.ok(Date.now() - started < 10_000, `${path}: ${Date.now() - started} ms`)
  }
})

test('the mouse leaves the window after the scrolling', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, newest } = all
  // The pointer of the system is a mouse to a page in a window. Without one, only the engine moves it.
  await engine.ok({ type: 'profiles.update', profileId, headless: true })
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/tall?with=card`)
  const { width, height, scale } = await windowOf(newest())
  const image = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)
  assertColour(pixel(image, Math.floor((width * scale) / 2), Math.floor((height * scale) / 2)), sectionColour(4), onScreen)
  assert.equal(await newest().evaluate(`document.documentElement.matches(':hover')`), false)
})

test('the last move of the mouse goes out of the window after the scrolling, also in a profile with a window', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/tall?with=card`)
  const { mouse } = newest()
  // Not what the page sees: in a window the pointer of the system can be over it.
  const moves: Array<{ x: number; y: number }> = []
  const move = mouse.move.bind(mouse)
  t.mock.method(mouse, 'move', (...args: Parameters<typeof move>) => {
    moves.push({ x: args[0], y: args[1] })
    return move(...args)
  })
  await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  const isOutside = ({ x, y }: { x: number; y: number }): boolean => x < 0 || y < 0
  assert.ok(moves.some((point) => !isOutside(point)), 'the mouse was never in the window')
  assert.ok(moves.slice(-1).some(isOutside), JSON.stringify(moves))
})

test('a capture changes no element and no style of the page', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/login`)
  const page = newest()
  await page.focus('[name=username]')
  await page.evaluate(`{
    globalThis.changes = 0
    new MutationObserver((records) => { changes += records.length })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
  }`)
  for (const fields of [{ format: 'png' }, { format: 'png', fullPage: false }, { format: 'pdf' }]) {
    await agent.capture(`/tabs/${id}/capture`, fields)
    assert.equal(await page.evaluate('changes'), 0, JSON.stringify(fields))
  }
})

// Pages that go away

test('a page that goes to another address during a capture ends it at once', async (t) => {
  const all = await setupCaptures(t, { limits: { lazySteps: 3 } })
  const { agent, site, newest, tmpDir } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/`)
  const page = newest()
  const { scale } = await windowOf(page)
  const fails = async (format: string): Promise<void> => {
    const started = Date.now()
    const { message, tabId } = await agent.fails(409, 'page_changed', 'POST', `/tabs/${id}/capture`, { body: { format, timeoutMs: 20_000 } })
    assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`)
    assert.equal(tabId, id)
    assert.ok(!message.includes(site.url))
  }
  const works = async (): Promise<void> => {
    assert.equal(page.url(), `${site.url}/blocks?n=40`)
    const image = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)
    assert.equal(image.height, 40 * BLOCK * scale)
    checkBlocks(image, onScreen, scale)
  }

  // While it is scrolled, by the first picture and by the print.
  for (const [on, format] of [['scroll', 'pdf'], ['resize', 'png'], ['beforeprint', 'pdf']] as const) {
    await agent.navigate(id, `${site.url}/leaves?on=${on}`)
    await fails(format)
  }
  await works()

  // By itself between two slices.
  await agent.navigate(id, `${site.url}/leaves`)
  let slices = 0
  onPicture(page, async (request, take) => {
    if (isSlice(request) && ++slices === 2) {
      await page.evaluate(`void setTimeout(() => { location.href = '/blocks?n=40' }, 0)`)
      await page.waitForURL('**/blocks?n=40')
    }
    return take(request)
  })
  await fails('png')
  assert.equal(slices, 2)
  await works()
  await assertNothingLeft(tmpDir)

  // The call that opens its own tab leaves it open too.
  const body = { url: `${site.url}/leaves?on=resize`, format: 'png' }
  const { tabId } = await agent.fails(409, 'page_changed', 'POST', '/capture', { body })
  assert.deepEqual((await agent.tabs('work')).map((tab) => tab.id), [id, tabId])
})

test('a tab that is closed or crashes and a browser that ends during a picture end the capture at once', async (t) => {
  const { engine, agent, site, profileId, newest } = await setupCaptures(t)
  // A browser that is ended from outside can't remove its own temporary files. Here they go with the test's folder.
  setEnvironment(t, { TMPDIR: tempDir(t) })
  for (const [how, status, code] of [['close', 404, 'tab_not_found'], ['crash', 404, 'tab_not_found'], ['end', 502, 'browser_ended']] as const) {
    const { id } = await agent.openTab('work', `${site.url}/login`)
    const page = newest()
    const protocol = await engine.context(profileId).newCDPSession(page)
    let ended = 0
    onPicture(page, () => {
      ended = Date.now()
      // The crash itself never answers.
      if (how === 'crash') protocol.send('Page.crash').catch(() => {})
      else if (how === 'end') process.kill(engine.profile(profileId)?.pid ?? 0, 'SIGKILL')
      else void page.close()
      return new Promise(() => {})
    })
    await agent.fails(status, code, 'POST', `/tabs/${id}/capture`, { body: { format: 'png', fullPage: false } })
    assert.ok(Date.now() - ended < 10_000, `${how}: ${Date.now() - ended} ms`)
  }
})

test('a new fragment in the address of the page does not end a capture', async (t) => {
  const { agent, site, newest } = await setupCaptures(t, { limits: { lazySteps: 3 } })
  for (const [on, format] of [['scroll', 'png'], ['resize', 'png'], ['beforeprint', 'pdf']]) {
    const { id } = await agent.openTab('work', `${site.url}/leaves?on=${on}&to=%23part`)
    await agent.capture(`/tabs/${id}/capture`, { format })
    assert.match(newest().url(), /#part$/)
  }
})

test('a capture goes on when a frame replaces its document', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', site.url + given(`<iframe src="${given('<p>Old</p>')}"></iframe>`))
  const page = newest()
  const frame = page.frames()[1]
  assert.ok(frame)
  const before = replacedDocuments()
  onPicture(page, async (request, take) => {
    await frame.evaluate(`void setTimeout(() => { location.href = 'javascript:"<p>New</p>"' })`)
    await waitFor('the new document', () => replacedDocuments().told > before.told, 5_000)
    return take(request)
  })
  await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage: false })
  assert.equal(replacedDocuments().told - before.told, 1)
  assert.equal(await frame.innerText('p'), 'New')
})

// What is put back

test('a capture that ends early leaves the page where it was', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/long?n=43`)
  const page = newest()
  const { scale } = await windowOf(page)
  const path = `/tabs/${id}/capture`
  const body = { format: 'png', fullPage: false }
  const top = 2 * SECTION
  await page.evaluate(`scrollTo(0, ${top})`)

  const client = new AbortController()
  const calling = agent.call('POST', path, { body, signal: client.signal })
  await waitFor('the scrolling', async () => Number(await page.evaluate('scrollY')) > 5_000)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  // The same call again, as an agent does.
  const image = decodePng((await agent.capture(path, body)).bytes)
  assert.equal(pixel(image, 400 * scale, 350 * scale), onScreen(sectionColour(2)))
  assert.equal(await page.evaluate('scrollY'), top)

  // An error of the browser in the middle of the page.
  const move = page.mouse.wheel.bind(page.mouse)
  let turns = 0
  page.mouse.wheel = (x, y) => (++turns > 3 ? Promise.reject(new Error('secret-marker')) : move(x, y))
  await agent.fails(500, 'internal', 'POST', path, { body })
  assert.equal(turns, 4)
  assert.equal(await page.evaluate('scrollY'), top)
})

/** The page moves a moment after it was put back to `top` from far below, `times` times. Notes when it was put back. */
const moving = (top: number, times: number): string => `{
  let [isDeep, left] = [false, ${times}]
  globalThis.returns = []
  addEventListener('scroll', () => {
    if (scrollY > 6000) isDeep = true
    if (!isDeep || scrollY !== ${top}) return
    returns.push(performance.now())
    if (left-- > 0) setTimeout(() => scrollTo(0, ${top + 7}), 100)
  })
}`

test('a page that moves a moment after it was put back is put back again', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/long?n=12`)
  const page = newest()
  const { height, scale } = await windowOf(page)
  const path = `/tabs/${id}/capture`
  await page.evaluate(moving(0, 1))
  const image = decodePng((await agent.capture(path, { format: 'png' })).bytes)
  checkLongPage(image, onScreen, { count: 12, windowHeight: height, scale })
  assert.equal(await page.evaluate('scrollY'), 0)

  // The same after an error of the browser far down in the page.
  await page.reload()
  await page.evaluate(`scrollTo(0, ${SECTION})`)
  await page.evaluate(moving(SECTION, 1))
  const wheel = page.mouse.wheel.bind(page.mouse)
  page.mouse.wheel = async (x, y) => {
    if (Number(await page.evaluate('scrollY')) > 6_000) throw new Error('secret-marker')
    await wheel(x, y)
  }
  await agent.fails(500, 'internal', 'POST', path, { body: { format: 'png', fullPage: false } })
  assert.equal((await page.evaluate<number[]>('returns')).length, 2)
  assert.equal(await page.evaluate('scrollY'), SECTION)
})

test('a box that moves a moment after it was put back is put back again', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/tall?with=menu`)
  const page = newest()
  await page.evaluate(`{
    const menu = document.getElementById('menu')
    let [hasMoved, isDone] = [false, false]
    menu.addEventListener('scroll', () => {
      if (menu.scrollTop > 0) hasMoved = true
      else if (hasMoved && !isDone) isDone = setTimeout(() => menu.scrollTo(0, 7), 100)
    })
  }`)
  // It opens under the mouse, so that it gets the wheel.
  const wheel = page.mouse.wheel.bind(page.mouse)
  page.mouse.wheel = async (x, y) => {
    await page.evaluate(SHOW_MENU)
    await wheel(x, y)
  }
  await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage: false })
  assert.ok(Number(await page.getAttribute('#menu', 'title')) > 0, 'the wheel has turned the menu')
  assert.equal(await page.evaluate(`document.getElementById('menu').scrollTop`), 0)
})

test('a page that never stays where it was put does not hold a capture', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/long?n=12`)
  const page = newest()
  await page.evaluate(moving(0, 1_000))
  await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  const returns = await page.evaluate<number[]>('returns')
  const took = (returns.at(-1) ?? 0) - (returns[0] ?? 0)
  assert.ok(returns.length > 2 && took < 2_000, `${returns.length} times in ${took} ms`)
})

test('the next call on a tab waits for the end of a picture that nobody wants any more', async (t) => {
  const { agent, site, newest } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/login`)
  const order: string[] = []
  onPicture(newest(), async (request, take) => {
    order.push('picture starts')
    await sleep(1_000)
    order.push('picture ends')
    return take(request)
  })
  const client = new AbortController()
  const body = { format: 'png', fullPage: false }
  const calling = agent.call('POST', `/tabs/${id}/capture`, { body, signal: client.signal })
  await waitFor('the picture', () => order.length === 1)
  client.abort()
  await assert.rejects(calling, { name: 'AbortError' })
  await agent.navigate(id, `${site.url}/`)
  assert.deepEqual(order, ['picture starts', 'picture ends'])
})

// Several at once

test('two captures take pictures at the same time, the others wait and can leave the line', async (t) => {
  const { agent, site, newest } = await setupCaptures(t, { limits: { quietMs: 50 } })
  const running: Array<() => void> = []
  let [now, most] = [0, 0]
  const open = async (): Promise<string> => {
    const { id } = await agent.openTab('work', `${site.url}/login`)
    onPicture(newest(), async (_request, take) => {
      most = Math.max(most, ++now)
      await new Promise<void>((resolve) => running.push(resolve))
      now--
      return take({})
    })
    return id
  }
  const tabs = [await open(), await open(), await open(), await open(), await open()]
  const body = { format: 'png', fullPage: false }
  const take = (id = ''): Promise<unknown> => agent.capture(`/tabs/${id}/capture`, body)
  const first = [take(tabs[0]), take(tabs[1])]
  await waitFor('two pictures', () => running.length === 2)

  // One runs out of time in the line, one loses its client and one gets its turn.
  const client = new AbortController()
  const late = agent.fails(504, 'timeout', 'POST', `/tabs/${tabs[2]}/capture`, { body: { ...body, timeoutMs: 1_500 } })
  const gone = agent.call('POST', `/tabs/${tabs[3]}/capture`, { body, signal: client.signal })
  await sleep(1_000)
  const third = take(tabs[4])
  client.abort()
  await assert.rejects(gone, { name: 'AbortError' })
  await late
  await sleep(1_000)
  assert.equal(running.length, 2)
  running[0]?.()
  await waitFor('the third picture', () => running.length === 3)
  running[1]?.()
  running[2]?.()
  await Promise.all([...first, third])
  assert.deepEqual([most, now], [2, 0])
})
