import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { joinPngs } from '../../src/png.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import type { Pixels } from '../helpers/png.ts'
import { decodePng, encodePng } from '../helpers/png.ts'

const FILTERS = [0, 1, 2, 3, 4]

function noise(width: number, height: number, channels: number): Pixels {
  return { width, height, channels, bytes: randomBytes(width * height * channels) }
}

async function joined(t: TestContext, images: Buffer[], onAsked: (n: number) => void = () => {}): Promise<Buffer> {
  const file = await open(join(tempDir(t), 'joined.png'), 'wx+')
  onCleanup(t, () => file.close())
  async function* slices(): AsyncGenerator<Buffer> {
    for (const [n, image] of images.entries()) {
      onAsked(n)
      yield await Promise.resolve(image)
    }
  }
  const { size, width, height } = await joinPngs(slices(), file)
  const result = Buffer.alloc((await file.stat()).size)
  await file.read(result, 0, result.length, 0)
  assert.equal(size, result.length)
  assert.deepEqual([result.readUInt32BE(16), result.readUInt32BE(20)], [width, height])
  return result
}

for (const channels of [3, 4]) {
  test(`images with ${channels} bytes per pixel and every filter are joined without a change`, async (t) => {
    for (const [width, heights] of [[1, [1]], [1, [1, 1, 2]], [7, [5, 1, 3]], [401, [90, 7, 200]]] as const) {
      for (const filter of FILTERS) {
        const parts = heights.map((height) => noise(width, height, channels))
        // The last one has another filter than the one it is joined to.
        const files = parts.map((part, n) => encodePng(part, (filter + n) % FILTERS.length))
        files.forEach((file, n) => assert.deepEqual(decodePng(file), parts[n]))
        assert.deepEqual(decodePng(await joined(t, files)), {
          width,
          height: heights.reduce<number>((sum, height) => sum + height, 0),
          channels,
          bytes: Buffer.concat(parts.map(({ bytes }) => bytes)),
        })
      }
    }
  })
}

test('what stands before the pixels, such as a colour profile, is kept from the first image', async (t) => {
  const file = await joined(t, [
    encodePng(noise(3, 2, 3), 4, Buffer.from('first-extra')),
    encodePng(noise(3, 2, 3), 4, Buffer.from('second-extra')),
  ])
  assert.equal(decodePng(file).height, 4)
  assert.ok(file.includes('first-extra') && !file.includes('second-extra'))
})

test('the next image is asked for only when the one before is used up', async (t) => {
  const asked: number[] = []
  const images = [encodePng(noise(300, 300, 4), 1), Buffer.from('no image'), encodePng(noise(300, 300, 4), 1)]
  await assert.rejects(joined(t, images, (n) => asked.push(n)), { message: 'the image is damaged' })
  assert.deepEqual(asked, [0, 1])
})

test('a damaged image and one that does not fit are refused', async (t) => {
  const good = encodePng(noise(20, 20, 3), 4)
  const changed = (at: number): Buffer => {
    const copy = Buffer.from(good)
    copy[at] = (copy[at] ?? 0) ^ 1
    return copy
  }
  const cases: Record<string, Buffer> = {
    'a changed byte in the pixels': changed(good.length - 100),
    'a changed height': changed(23),
    'a cut file': good.subarray(0, -40),
    'no pixels': Buffer.concat([good.subarray(0, 33), good.subarray(-12)]),
    'an empty file': Buffer.alloc(0),
    'another width': encodePng(noise(21, 20, 3), 4),
    'another colour type': encodePng(noise(20, 20, 4), 4),
  }
  for (const [what, bad] of Object.entries(cases)) {
    await assert.rejects(joined(t, [good, bad]), Error, what)
  }
  await assert.rejects(joined(t, []), Error, 'nothing to join')
})

test('an error while the next image is made comes out as it is', async (t) => {
  const file = await open(join(tempDir(t), 'joined.png'), 'wx+')
  onCleanup(t, () => file.close())
  const failure = new Error('no more')
  async function* slices(): AsyncGenerator<Buffer> {
    yield await Promise.resolve(encodePng(noise(20, 20, 3), 4))
    throw failure
  }
  await assert.rejects(joinPngs(slices(), file), (error) => error === failure)
  // The file is still open, for whoever owns it.
  assert.ok((await file.stat()).isFile())
})
