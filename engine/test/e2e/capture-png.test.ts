import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchSettings, PatchrightDriver } from '../../src/browser/patchright.ts'
import { capturePage } from '../../src/capture.ts'
import { Line } from '../../src/jobs.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import { Pointer } from '../../src/pointer.ts'
import { MARKS, SECTION, sectionColour, startSite } from '../site/server.ts'
import {
  assertColour,
  assertNothingLeft,
  checkLongPage,
  coloursOf,
  installed,
  isSlice,
  measureColours,
  onPicture,
  setupCaptures,
  windowOf,
} from '../helpers/capture.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR, SANDBOX } from '../helpers/environment.ts'
import { loadLibrary } from '../helpers/library.ts'
import type { Pixels } from '../helpers/png.ts'
import { decodePng, pixel, runs } from '../helpers/png.ts'
import { firstTab, windowIdOf } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

test('a PNG has the whole page with what loads late, also past 16,384 pixels', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, captureDir, tmpDir } = all
  const onScreen = await measureColours(all)
  const { headers, bytes } = await agent.capture('/capture', { url: `${site.url}/long`, format: 'png' })
  assert.equal(headers.get('x-tabganger-truncated'), null)
  assert.equal(headers.get('x-tabganger-file'), null)
  assert.equal(headers.get('cache-control'), 'no-store')
  assert.equal(headers.get('x-content-type-options'), 'nosniff')

  const image = decodePng(bytes)
  const { scale, width, height } = await windowOf(all.newest())
  assert.deepEqual([image.width, image.height], [width * scale, 40 * SECTION * scale])
  checkLongPage(image, onScreen, { count: 40, windowHeight: height, scale })

  // The call took its tab with it, and nothing is saved unasked.
  assert.deepEqual(await agent.tabs('work'), [])
  assert.equal(engine.context(profileId).pages().length, 1)
  assert.equal(existsSync(captureDir), false)
  await assertNothingLeft(tmpDir)
})

test('a tab that was scrolled is captured from its top and a window as it is', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/long?n=12`)
  const page = newest()
  const { width, height, scale } = await windowOf(page)
  const top = 4 * SECTION
  await page.evaluate(`scrollTo(0, ${top})`)

  const view = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage: false })).bytes)
  assert.deepEqual([view.width, view.height], [width * scale, height * scale])
  assert.equal(await page.evaluate('scrollY'), top)
  assert.equal(pixel(view, 300, 350 * scale), onScreen(sectionColour(4)))
  // Both stick to the window.
  assert.deepEqual(runs(view, 0, onScreen(MARKS.sticky)), [[0, 20 * scale]])
  assert.deepEqual(runs(view, 0, onScreen(MARKS.fixed)), [[(height - 30) * scale, 30 * scale]])
  // The rest of the page has loaded too.
  assert.equal(await page.innerText('#late'), 'Seen')

  const full = decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)
  assert.equal(full.height, 12 * SECTION * scale)
  checkLongPage(full, onScreen, { count: 12, windowHeight: height, scale })
  assert.equal(await page.evaluate('scrollY'), 0)
  assert.equal((await agent.tabs('work')).length, 1)
})

test('a page over the limit is cut there and the answer says so', async (t) => {
  const all = await setupCaptures(t, { limits: { maxCaptureHeight: 17_100 } })
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { headers, bytes } = await agent.capture('/capture', { url: `${site.url}/long?n=30`, format: 'png' })
  assert.equal(headers.get('x-tabganger-truncated'), 'true')
  const image = decodePng(bytes)
  const { scale, height } = await windowOf(newest())
  assert.equal(image.height, 17_100 * scale)
  checkLongPage(image, onScreen, { count: 30, windowHeight: height, scale })
})

test('a page that grows at its end is scrolled until it stops, or until the limit', async (t) => {
  const { agent, site } = await setupCaptures(t, { limits: { lazySteps: 40 } })
  const heightOf = async (query: string): Promise<number> => {
    const { bytes } = await agent.capture('/capture', { url: `${site.url}/long?${query}`, format: 'png' })
    return bytes.readUInt32BE(20) / SECTION
  }
  assert.equal(await heightOf('n=4&more=2'), 24)
  const endless = await heightOf('n=4&more=1000')
  assert.ok(endless > 24 && endless < 100, String(endless))
})

test('a page that gets shorter in the middle gives a picture of what is left', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/long?n=26`)
  const page = newest()
  const { width, scale } = await windowOf(page)
  let slices = 0
  onPicture(page, async (request, take) => {
    const picture = await take(request)
    if (isSlice(request) && ++slices === 1) {
      await page.evaluate(`document.querySelectorAll('section').forEach((section, n) => n >= 15 && section.remove())`)
    }
    return picture
  })
  const { bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  const image = decodePng(bytes)
  assert.deepEqual([image.width, image.height], [width * scale, 15 * SECTION * scale])
  for (let n = 0; n < 15; n++) {
    assertColour(pixel(image, 400 * scale, (n * SECTION + 350) * scale), sectionColour(n), onScreen, `section ${n}`)
  }
})

test('a slice that does not fit gives an error, keeps the tab and leaves no file', async (t) => {
  const { agent, site, newest, tmpDir, captureDir } = await setupCaptures(t)
  const { id } = await agent.openTab('work', `${site.url}/long?n=26`)
  let slices = 0
  onPicture(newest(), (request, take) => {
    const { clip } = request
    if (!clip || !isSlice(request) || ++slices !== 2) return take(request)
    return take({ ...request, clip: { ...clip, width: clip.width - 10 } })
  })
  const body = { format: 'png', save: true }
  const { message, tabId } = await agent.fails(500, 'internal', 'POST', `/tabs/${id}/capture`, { body })
  assert.match(message, /could not be captured/)
  assert.equal(tabId, id)
  assert.equal(slices, 2)
  assert.deepEqual(readdirSync(captureDir), [])
  await assertNothingLeft(tmpDir)
  await agent.capture(`/tabs/${id}/capture`, body)
})

test('a tab behind another one is captured as it is now, also at the same time', async (t) => {
  const all = await setupCaptures(t)
  const { engine, agent, site, profileId, newest } = all
  const onScreen = await measureColours(all)
  const { id: behind } = await agent.openTab('work', `${site.url}/long?n=14`)
  const page = newest()
  const { height, scale } = await windowOf(page)
  // A tab of an agent has a window of its own. One that its page opens comes up in front of it in the same window.
  await page.evaluate(`document.body.insertAdjacentHTML('afterbegin', '<a id="open" href="/long?n=16" target="_blank" style="position:absolute">Open</a>')`)
  await page.click('#open')
  const front = await waitFor('the tab that the page opened', async () =>
    (await agent.tabs('work')).find(({ id, url, title }) => id !== behind && url === `${site.url}/long?n=16` && title !== '')?.id)
  const context = engine.context(profileId)
  assert.notEqual(newest(), page)
  assert.equal(await windowIdOf(context, page), await windowIdOf(context, newest()))
  await page.evaluate("document.getElementById('open').remove()")
  await page.evaluate(`document.querySelector('section').style.background = '${sectionColour(50)}'`)
  const images = await Promise.all(
    [behind, front].map(async (id) => decodePng((await agent.capture(`/tabs/${id}/capture`, { format: 'png' })).bytes)),
  )
  const [first, second] = images
  assert.ok(first && second)
  assert.deepEqual([first.height, second.height], [14 * SECTION * scale, 16 * SECTION * scale])
  assertColour(pixel(first, 400 * scale, 350 * scale), sectionColour(50), onScreen)
  for (let n = 1; n < 14; n++) {
    assertColour(pixel(first, 400 * scale, (n * SECTION + 350) * scale), sectionColour(n), onScreen, `section ${n}`)
  }
  checkLongPage(second, onScreen, { count: 16, windowHeight: height, scale })
})

test('a screen with two device pixels per CSS pixel', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const [userDataDir, tmpDir] = [tempDir(t), tempDir(t)]
  // The engine never starts a browser with this argument, so the capture runs without it here.
  assert.ok((await new PatchrightDriver({ browsersDir: BROWSERS_DIR, tmpDir }).status()).installed)
  const { settings } = launchSettings({ userDataDir, downloadsDir: tmpDir, sandbox: SANDBOX, keychain: 'mock', headless: false, browser: 'own' }, tmpDir)
  const args = [...(settings.args ?? []), '--force-device-scale-factor=2']
  const context = await (await loadLibrary()).chromium.launchPersistentContext(userDataDir, { ...settings, args })
  onCleanup(t, () => context.close())
  const page = firstTab(context)
  const pointer = new Pointer(page)
  const tools = { step: <T>(work: () => Promise<T>) => work(), limits: DEFAULT_LIMITS, tmpDir, line: new Line(1), passChallenge: () => Promise.resolve(false) }
  const take = async (fullPage: boolean): Promise<Pixels> => {
    const { file, size } = await capturePage(pointer, { format: 'png', fullPage }, tools)
    const bytes = Buffer.alloc(size)
    await file.read(bytes, 0, size, 0)
    await file.close()
    return decodePng(bytes)
  }
  await page.goto(`${site.url}/colours?n=100`)
  const onScreen = coloursOf(await take(false), 2)
  await page.goto(`${site.url}/long?n=16`)
  const { width, height, scale } = await windowOf(page)
  assert.equal(scale, 2)
  const image = await take(true)
  assert.deepEqual([image.width, image.height], [width * 2, 16 * SECTION * 2])
  checkLongPage(image, onScreen, { count: 16, windowHeight: height, scale })
})

test('ImageMagick reads the same pixels', async (t) => {
  if (!installed('convert', '-version')) return t.skip('ImageMagick is not installed')
  const { agent, site } = await setupCaptures(t)
  // Two slices. ImageMagick refuses pictures of more than 16,000 rows by default.
  const { bytes } = await agent.capture('/capture', { url: `${site.url}/long?n=14`, format: 'png' })
  const image = decodePng(bytes)
  const file = join(tempDir(t), 'capture.png')
  writeFileSync(file, bytes)
  const pixels = execFileSync('convert', [file, '-depth', '8', 'rgb:-'], { maxBuffer: 1024 * 1024 * 1024 })
  assert.equal(image.channels, 3)
  assert.ok(pixels.equals(image.bytes))
})
