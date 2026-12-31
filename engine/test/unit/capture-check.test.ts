import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OnScreen } from '../helpers/capture.ts'
import { checkBlocks, checkLongPage } from '../helpers/capture.ts'
import type { Pixels } from '../helpers/png.ts'
import { BLOCK, MARKS, SECTION, sectionColour } from '../site/server.ts'

/** Changes every colour but black and white, as a display with a colour profile does. */
const onScreen: OnScreen = (css) => {
  const values = named(css).split(',').map(Number)
  return values.map((value, n) => Math.round(255 * ((7 * value + (values[(n + 1) % 3] ?? 0)) / 8 / 255) ** 0.8)).join()
}

/** The colour as the page names it. */
const named: OnScreen = (css) => css.slice(4, -1)

const SHADES = { 'of the screen': onScreen, 'of the page': named }

const threeAway = (colour: string): string => colour.split(',').map((value) => Number(value) + 3).join()

interface Area {
  x?: number
  y: number
  width?: number
  height: number
  colour: string
}

/** Paints the areas one over the other. */
function paint(width: number, height: number, areas: Area[]): Pixels {
  const bytes = Buffer.alloc(width * height * 3)
  for (const area of areas) {
    const row = Buffer.alloc((area.width ?? width) * 3, Buffer.from(area.colour.split(',').map(Number)))
    for (let y = area.y; y < area.y + area.height; y++) row.copy(bytes, (y * width + (area.x ?? 0)) * 3)
  }
  return { width, height, channels: 3, bytes }
}

/** The rows of `upper` above the row `y` and the rows of `lower` from there on. */
function cutAt(y: number, upper: Pixels, lower: Pixels): Pixels {
  const at = y * upper.width * upper.channels
  return { ...upper, bytes: Buffer.concat([upper.bytes.subarray(0, at), lower.bytes.subarray(at)]) }
}

// With an odd number the middle of the picture is inside of a block.
const BLOCKS = 13

const blocks = (shade: OnScreen, ...extra: Area[]): Pixels =>
  paint(2, BLOCKS * BLOCK, [
    ...Array.from({ length: BLOCKS }, (_, n) => ({ y: n * BLOCK, height: BLOCK, colour: shade(sectionColour(n)) })),
    ...extra,
  ])

const SECTIONS = 3
const WINDOW_HEIGHT = 600
const BARS = { fixed: { top: WINDOW_HEIGHT - 30, height: 30 }, sticky: { top: SECTION, height: 20 } }

/** What a picture of /long shows where the check looks. */
function longPage(shade: OnScreen, bars: Area[] = [bar('fixed', shade), bar('sticky', shade)], ...extra: Area[]): Pixels {
  const square = (y: number, css: string): Area => ({ x: 20, y, width: 100, height: 100, colour: shade(css) })
  return paint(160, SECTIONS * SECTION, [
    ...Array.from({ length: SECTIONS }, (_, n) => ({ y: n * SECTION, height: SECTION, colour: shade(sectionColour(n)) })),
    square(68, MARKS.image),
    square(SECTION + 68, MARKS.seen),
    square(2 * SECTION + 68, MARKS.image),
    ...bars,
    ...extra,
  ])
}

function bar(name: keyof typeof BARS, shade: OnScreen, y = BARS[name].top): Area {
  return { y, height: BARS[name].height, colour: shade(MARKS[name]) }
}

const checkLong = (image: Pixels): void => checkLongPage(image, onScreen, { count: SECTIONS, windowHeight: WINDOW_HEIGHT })

test('the screen of these tests changes every colour that is checked', () => {
  const colours = [...Object.values(MARKS), ...Array.from({ length: 28 }, (_, n) => sectionColour(n))]
  const shown = colours.map(onScreen).filter((colour) => colours.map(named).includes(colour))
  assert.deepEqual(shown, ['0,0,0'])
})

for (const [name, shade] of Object.entries(SHADES)) {
  test(`blocks in the colours ${name} pass`, () => checkBlocks(blocks(shade), onScreen, 1))

  const row = (colour: string): Area => ({ y: 700, height: 1, colour })
  for (const [what, colour, kind] of [
    ['a white row', '255,255,255', 'white'],
    ['a black row', '0,0,0', 'black'],
    ['a row that is 3 away from the colour on the screen', threeAway(onScreen(sectionColour(1))), 'near'],
    ['a row that is 3 away from the colour of the page', threeAway(named(sectionColour(1))), 'near'],
    ['a row with the colour of another block on the screen', onScreen(sectionColour(2)), 'other block (2)'],
    ['a row with the colour of another block of the page', named(sectionColour(2)), 'other block (2)'],
    ['a row with any other colour', '255,0,0', 'other'],
  ] as const) {
    test(`${what} fails between blocks in the colours ${name}`, () => {
      assert.throws(
        () => checkBlocks(blocks(shade, row(colour)), onScreen, 1),
        (error: Error) => error.message.endsWith(`first 700 (${colour}, expected ${onScreen(sectionColour(1))} or ${
          named(sectionColour(1))}), last 700, kinds: ${kind} 1 (rows 700 to 700)`),
      )
    })
  }

  test(`a long page in the colours ${name} passes`, () => checkLong(longPage(shade)))

  for (const [what, y, css] of [
    ['section 1', SECTION + SECTION / 2, sectionColour(1)],
    ['the image of section 2', 2 * SECTION + 118, MARKS.image],
    ['the text that changes when it is seen', SECTION + 118, MARKS.seen],
  ] as const) {
    test(`${what} of a long page in the colours ${name} fails in any other colour`, () => {
      const others = ['255,255,255', '0,0,0', onScreen(sectionColour(2)), named(sectionColour(2)), onScreen(MARKS.waiting), named(MARKS.waiting)]
      const near = [onScreen(css), named(css)].map((colour) => colour.split(',').map((value) => Math.abs(Number(value) - 3)).join())
      for (const colour of [...others, ...near]) {
        assert.throws(
          () => checkLong(longPage(shade, undefined, { y, height: 1, colour })),
          { message: `${what}: ${colour}, expected ${onScreen(css)} or ${named(css)}` },
        )
      }
    })
  }
}

test('blocks and a long page pass when the upper half has the colours of one kind and the lower half those of the other', () => {
  for (const [upper, lower] of [[onScreen, named], [named, onScreen]] as const) {
    checkBlocks(cutAt((BLOCKS * BLOCK) / 2, blocks(upper), blocks(lower)), onScreen, 1)
    checkLong(cutAt((SECTIONS * SECTION) / 2, longPage(upper), longPage(lower)))
  }
})

for (const name of ['fixed', 'sticky'] as const) {
  const { top, height } = BARS[name]
  const other = name === 'fixed' ? 'sticky' : 'fixed'

  test(`a ${name} bar passes when it is half in one colour and half in the other`, () => {
    for (const [upper, lower] of [[onScreen, named], [named, onScreen]] as const) {
      checkLong(cutAt(top + height / 2, longPage(upper), longPage(lower)))
    }
  })

  // The place of a second bar, where the check looks for nothing else.
  const second = 1_800
  for (const [what, bars, found] of [
    ['is one row too low', [bar(name, onScreen, top + 1)], [[top + 1, height]]],
    ['is one row too low in the colour of the page', [bar(name, named, top + 1)], [[top + 1, height]]],
    ['is missing', [], []],
    ['shows twice in the colour of the screen', [bar(name, onScreen), bar(name, onScreen, second)], [[top, height], [second, height]]],
    ['shows twice in the colour of the page', [bar(name, named), bar(name, named, second)], [[top, height], [second, height]]],
    ['shows twice, first in the colour of the screen', [bar(name, onScreen), bar(name, named, second)], [[top, height], [second, height]]],
    ['shows twice, first in the colour of the page', [bar(name, named), bar(name, onScreen, second)], [[top, height], [second, height]]],
    ['shows twice without a gap', [bar(name, onScreen), bar(name, named, top + height)], [[top, 2 * height]]],
  ] as Array<[string, Area[], number[][]]>) {
    test(`a ${name} bar that ${what} fails`, () => {
      const image = longPage(onScreen, [bar(other, onScreen), ...bars])
      assert.throws(() => checkLong(image), { name: 'AssertionError', actual: found, expected: [[top, height]] })
    })
  }
}
