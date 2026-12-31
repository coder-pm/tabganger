import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MARKS, sectionColour } from '../site/server.ts'
import { bothColours, checkBlocks, isColour, keepPicture, measureColours, setupCaptures, windowOf, WrongPoints } from '../helpers/capture.ts'
import { decodePng, pixel } from '../helpers/png.ts'

// Sizes at which the browser gives a wrong picture without an error if it is asked the wrong way.

test('the first picture of a page without any text has no hole', async (t) => {
  // The scrolling is not needed here. Less of it makes room for more rounds.
  const all = await setupCaptures(t, { limits: { lazySteps: 2, quietMs: 50 } })
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { scale } = await windowOf(newest())
  for (const query of ['', '?gradient']) {
    for (let n = 0; n < 5; n++) {
      // Each call has a tab of its own.
      const { bytes } = await agent.capture('/capture', { url: `${site.url}/blocks${query}`, format: 'png' })
      const image = decodePng(bytes)
      try {
        assert.equal(image.height, 7_000 * scale)
        checkBlocks(image, onScreen, scale, bytes)
      } catch (error) {
        throw new Error(`/blocks${query}, round ${n + 1} of 5: ${(error as Error).message}`, { cause: error })
      }
    }
  }
})

for (const percent of [125, 110, 100, 80]) {
  const zoom = percent / 100
  test(`a zoom of ${percent} % changes the scale of a picture and cuts nothing`, async (t) => {
    const all = await setupCaptures(t, { limits: { maxCaptureHeight: 12_100, lazySteps: 4 } })
    const { agent, site, newest, profileId, tmpDir } = all
    // Where the browser keeps what the user has set with Cmd and plus.
    const settings = join(tmpDir, '..', 'profiles', profileId, 'Default')
    mkdirSync(settings, { recursive: true })
    const zoomed = { '127.0.0.1': { last_modified: '13400000000000000', zoom_level: Math.log(zoom) / Math.log(1.2) } }
    writeFileSync(join(settings, 'Preferences'), JSON.stringify({ partition: { per_host_zoom_levels: { x: zoomed } } }))

    const onScreen = await measureColours(all)
    const { id } = await agent.openTab('work', `${site.url}/blocks?n=24`)
    const page = newest()
    const { width, height, scale } = await windowOf(page)
    const pixelRatio = scale / zoom
    assert.ok(Math.abs(pixelRatio - Math.round(pixelRatio * 100) / 100) < 0.001, `the zoom is not set: ${scale}`)
    const take = async (fullPage: boolean) => {
      const { headers, bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage })
      return { bytes, image: decodePng(bytes), cut: headers.get('x-tabganger-truncated') }
    }

    await page.evaluate('scrollTo(0, 1000)')
    const { image: view } = await take(false)
    // The browser rounds the size of the window.
    assert.ok(Math.abs(view.width - width * scale) < scale + 1 && Math.abs(view.height - height * scale) < scale + 1)
    for (const y of [10, view.height - 1]) {
      const n = Math.floor((1_000 + y / scale) / 500)
      assert.equal(pixel(view, 10, y), onScreen(sectionColour(n)), `row ${y}`)
    }

    const { bytes, image: whole, cut } = await take(true)
    assert.deepEqual([whole.height, whole.width], [Math.round(12_000 * scale), view.width])
    assert.equal(cut, null)
    checkBlocks(whole, onScreen, scale, bytes)

    await agent.navigate(id, `${site.url}/blocks?n=26`)
    const long = await take(true)
    assert.deepEqual([long.image.height, long.cut], [Math.round(12_100 * scale), 'true'])
    checkBlocks(long.image, onScreen, scale, long.bytes)
  })
}

test('a page wider than the limit is cut there, and what is left has no empty areas', async (t) => {
  const all = await setupCaptures(t, { limits: { lazySteps: 2 } })
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { scale } = await windowOf(newest())
  const { headers, bytes } = await agent.capture('/capture', { url: `${site.url}/blocks?n=24&width=40000&gradient`, format: 'png' })
  assert.equal(headers.get('x-tabganger-truncated'), 'true')
  const image = decodePng(bytes)
  assert.deepEqual([image.width, image.height], [16_384 * scale, 12_000 * scale])
  const wrong = new WrongPoints(onScreen)
  let first = ''
  for (let y = 2; y < image.height; y += 35) {
    const n = Math.floor(y / scale / 500)
    const css = sectionColour(n)
    for (let x = 0; x < image.width; x += 40) {
      const actual = pixel(image, x, y)
      if (isColour(actual, css, onScreen)) continue
      if (wrong.count === 0) first = `row ${y}, column ${x} (${actual}, expected ${bothColours(css, onScreen).join(' or ')})`
      wrong.add(x, y, actual, n)
    }
  }
  if (wrong.count > 0) assert.fail(`wrong points: ${wrong.count}, first ${first}, ${wrong.kinds(true)}, ${keepPicture(bytes)}`)
})

test('a page that is as wide as its window gets the width of the window', async (t) => {
  const all = await setupCaptures(t)
  const { agent, site, newest } = all
  const onScreen = await measureColours(all)
  const { id } = await agent.openTab('work', `${site.url}/login`)
  const { width, height, scale } = await windowOf(newest())
  const { headers, bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'png' })
  const image = decodePng(bytes)
  assert.deepEqual([image.width, image.height], [width * scale, height * scale])
  assert.equal(headers.get('x-tabganger-truncated'), null)
  assert.ok(!isColour(pixel(image, image.width - 1, image.height - 1), MARKS.fixed, onScreen))
})
