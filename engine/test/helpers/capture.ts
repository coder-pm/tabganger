import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { EngineConfig } from '../../src/engine.ts'
import type { Site } from '../site/server.ts'
import { BLOCK, MARKS, SECTION, sectionColour, startSite } from '../site/server.ts'
import { Agent } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import type { LiveEngine } from '../helpers/in-process.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
import { loadLibrary } from './library.ts'
import type { Pixels } from '../helpers/png.ts'
import { decodePng, pixel, runs } from '../helpers/png.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'

export interface CaptureSetup {
  engine: LiveEngine
  agent: Agent
  site: Site
  profileId: string
  captureDir: string
  tmpDir: string
  /** The newest tab in the browser of the profile. */
  newest: () => Page
}

/** Adds the words of TABGANGER_TEST_CAPTURE_ARGS to the arguments of the browser. */
async function addBrowserArgs(t: TestContext): Promise<void> {
  const words = (process.env.TABGANGER_TEST_CAPTURE_ARGS ?? '').split(/\s+/).filter((word) => word !== '')
  if (words.length === 0) return
  const { chromium } = await loadLibrary()
  const launch = chromium.launchPersistentContext.bind(chromium)
  t.mock.method(chromium, 'launchPersistentContext', (folder: string, options: Parameters<typeof launch>[1] = {}) =>
    launch(folder, { ...options, args: [...(options.args ?? []), ...words] }),
  )
}

/** An engine with a default profile and a capture folder that does not exist yet. */
export async function setupCaptures(t: TestContext, config: Partial<EngineConfig> = {}): Promise<CaptureSetup> {
  await addBrowserArgs(t)
  const site = await startSite()
  onCleanup(t, () => site.close())
  const dataDir = tempDir(t)
  const captureDir = join(tempDir(t), 'new', 'captures')
  const engine = await startLiveEngine(t, dataDir, { captureDir, ...config })
  const profileId = await engine.create('work')
  await engine.ok({ type: 'settings.update', defaultProfile: profileId })
  const newest = (): Page => {
    const page = engine.context(profileId).pages().at(-1)
    assert.ok(page)
    return page
  }
  return { engine, agent: new Agent(engine.state.api.port), site, profileId, captureDir, tmpDir: join(dataDir, 'tmp'), newest }
}

/** Fails when a capture has left a file, or an open one that has no name any more. */
export async function assertNothingLeft(tmpDir: string): Promise<void> {
  const left = (): string[] => {
    const names = readdirSync(tmpDir).filter((name) => name.startsWith('capture'))
    // Only Linux shows these.
    if (!existsSync('/proc/self/fd')) return names
    const open = readdirSync('/proc/self/fd').map((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`)
      } catch {
        return ''
      }
    })
    return [...names, ...open.filter((path) => path.startsWith(join(tmpDir, 'capture')))]
  }
  assert.deepEqual(readdirSync(tmpDir).filter((name) => name.startsWith('capture')), [])
  await waitFor(`the end of ${left().join()}`, () => left().length === 0, 500)
}

export interface PictureRequest {
  captureBeyondViewport?: boolean
  clip?: { x: number; y: number; width: number; height: number; scale: number }
}

type Take = (request: PictureRequest) => Promise<unknown>

/** Puts the hook between the engine and the browser for every picture of this page. */
export function onPicture(page: Page, hook: (request: PictureRequest, take: Take) => Promise<unknown>): void {
  const context = page.context()
  const connect = context.newCDPSession.bind(context)
  context.newCDPSession = async (target) => {
    const session = await connect(target)
    if (target !== page) return session
    const send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>
    const hooked = (method: string, params?: object): Promise<unknown> =>
      method === 'Page.captureScreenshot' ? hook(params ?? {}, (request) => send(method, request)) : send(method, params)
    return Object.assign(session, { send: hooked })
  }
}

/** Whether this is a part of a full page. The engine takes a picture of the window before the first one. */
export const isSlice = ({ clip }: PictureRequest): boolean => clip !== undefined && clip.height > 1_500

export type OnScreen = (css: string) => string

/** What the screen makes of the colours of the test site. The browser applies the display's profile. */
export async function measureColours({ agent, site, newest }: CaptureSetup): Promise<OnScreen> {
  const { id } = await agent.openTab('work', `${site.url}/colours?n=100`)
  const { scale } = await windowOf(newest())
  const { bytes } = await agent.capture(`/tabs/${id}/capture`, { format: 'png', fullPage: false })
  await agent.call('DELETE', `/tabs/${id}`)
  return coloursOf(decodePng(bytes), scale)
}

export function coloursOf(image: Pixels, scale: number): OnScreen {
  const colours = [...Object.values(MARKS), ...Array.from({ length: 100 }, (_, n) => sectionColour(n))]
  return (css) => {
    const n = colours.indexOf(css)
    assert.ok(n >= 0, css)
    const at = (square: number): number => Math.floor((square * 20 + 10) * scale)
    return pixel(image, at(n % 10), at(Math.floor(n / 10)))
  }
}

/**
 * What a CSS colour can be in a picture of a whole page: the colour on the screen or the one that the page names.
 * The picture is taken in parts. The browser does not always apply the display's profile to every part.
 */
export const bothColours = (css: string, onScreen: OnScreen): string[] => [...new Set([onScreen(css), css.slice(4, -1)])]

export const isColour = (actual: string, css: string, onScreen: OnScreen): boolean => bothColours(css, onScreen).includes(actual)

/** Fails unless a point of a picture of a whole page has one of the two colours of `css`. */
export function assertColour(actual: string, css: string, onScreen: OnScreen, what?: string): void {
  assert.ok(isColour(actual, css, onScreen), `${what === undefined ? '' : `${what}: `}${actual}, expected ${bothColours(css, onScreen).join(' or ')}`)
}

/** The runs of rows that have either colour of `css` in one column. A run can begin in one part and end in the next. */
function runsOfBoth(image: Pixels, x: number, css: string, onScreen: OnScreen): Array<[number, number]> {
  const found = bothColours(css, onScreen).flatMap((colour) => runs(image, x, colour))
  const joined: Array<[number, number]> = []
  for (const [top, rows] of found.sort(([a], [b]) => a - b)) {
    const last = joined.at(-1)
    if (last && last[0] + last[1] === top) last[1] += rows
    else joined.push([top, rows])
  }
  return joined
}

/** Checks everything on the picture of /long that ends inside of it. */
export function checkLongPage(image: Pixels, onScreen: OnScreen, options: { count: number; windowHeight: number; scale?: number }): void {
  const { count, windowHeight, scale = 1 } = options
  const check = (x: number, y: number, css: string, what: string): void => assertColour(pixel(image, x * scale, y * scale), css, onScreen, what)
  const wide = Math.floor(image.width / scale)
  const shown = Math.min(count, Math.floor(image.height / scale / SECTION))
  for (let n = 0; n < shown; n++) {
    const top = n * SECTION
    check(Math.floor(wide * 0.75), top + SECTION / 2, sectionColour(n), `section ${n}`)
    if (n % 2 === 0) check(70, top + 118, MARKS.image, `the image of section ${n}`)
  }
  if (shown === count) {
    const late = (count - 2) * SECTION + (count % 2 === 0 ? 238 : 118)
    check(70, late, MARKS.seen, 'the text that changes when it is seen')
  }
  // Once each, where a user sees them at the top of the page, over the full width.
  for (const x of [0, image.width - 1]) {
    assert.deepEqual(runsOfBoth(image, x, MARKS.fixed, onScreen), [[(windowHeight - 30) * scale, 30 * scale]])
    assert.deepEqual(runsOfBoth(image, x, MARKS.sticky, onScreen), [[SECTION * scale, 20 * scale]])
  }
}

/** What a wrong point of block `n` shows. The first kind that fits counts. */
function kindOf(actual: string, n: number, onScreen: OnScreen): string {
  if (actual === '255,255,255') return 'white'
  if (actual === '0,0,0') return 'black'
  const isNear = (colour: string): boolean => {
    const expected = colour.split(',').map(Number)
    return actual.split(',').every((value, channel) => Math.abs(Number(value) - (expected[channel] ?? 0)) <= 4)
  }
  if (bothColours(sectionColour(n), onScreen).some(isNear)) return 'near'
  for (let m = 0; m < 28; m++) if (m !== n && isColour(actual, sectionColour(m), onScreen)) return `other block (${m})`
  return 'other'
}

/** The wrong points of a picture of /blocks, by what they show. */
export class WrongPoints {
  count = 0
  readonly #onScreen: OnScreen
  readonly #kinds = new Map<string, { count: number; rows: [number, number]; columns: [number, number] }>()

  constructor(onScreen: OnScreen) {
    this.#onScreen = onScreen
  }

  /** Takes a point of block `n` that has the colour `actual`. */
  add(x: number, y: number, actual: string, n: number): void {
    this.count++
    const name = kindOf(actual, n, this.#onScreen)
    const kind = this.#kinds.get(name) ?? { count: 0, rows: [y, y], columns: [x, x] }
    kind.count++
    kind.rows = [Math.min(kind.rows[0], y), Math.max(kind.rows[1], y)]
    kind.columns = [Math.min(kind.columns[0], x), Math.max(kind.columns[1], x)]
    this.#kinds.set(name, kind)
  }

  kinds(withColumns = false): string {
    const parts = [...this.#kinds].map(([name, { count, rows, columns }]) =>
      `${name} ${count} (rows ${rows.join(' to ')}${withColumns ? `, columns ${columns.join(' to ')}` : ''})`)
    return `kinds: ${parts.join(', ')}`
  }
}

/** Keeps the picture of a failed check where the end of the test does not remove it. Returns the words for the message. */
export function keepPicture(png: Buffer): string {
  const file = join(tmpdir(), `tabganger-failed-capture-${randomUUID()}.png`)
  writeFileSync(file, png)
  return `the picture is ${file}`
}

/** Checks every row of a picture of /blocks in two columns, up to the last pixel. With `png` a failure keeps the picture. */
export function checkBlocks(image: Pixels, onScreen: OnScreen, scale: number, png?: Buffer): void {
  for (const x of [0, image.width - 1]) {
    const wrong = new WrongPoints(onScreen)
    let [first, last] = [0, 0]
    let colours = ''
    for (let y = 0; y < image.height; y++) {
      const at = (y + 0.5) / scale / BLOCK
      // Where two blocks meet inside of a pixel, it has a colour in between.
      if (Math.abs(at - Math.round(at)) * BLOCK * scale < 1) continue
      const n = Math.floor(at)
      const [actual, css] = [pixel(image, x, y), sectionColour(n)]
      if (isColour(actual, css, onScreen)) continue
      if (wrong.count === 0) [first, colours] = [y, `${actual}, expected ${bothColours(css, onScreen).join(' or ')}`]
      wrong.add(x, y, actual, n)
      last = y
    }
    if (wrong.count === 0) continue
    const message = `wrong rows in column ${x}: ${wrong.count} of ${image.height}, first ${first} (${colours}), last ${last}, ${wrong.kinds()}`
    assert.fail(png ? `${message}, ${keepPicture(png)}` : message)
  }
}

export const windowOf = (page: Page): Promise<{ width: number; height: number; scale: number }> =>
  page.evaluate('({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })')

/** Whether a program is on this computer. */
export function installed(program: string, argument: string): boolean {
  try {
    execFileSync(program, [argument], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
