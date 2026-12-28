import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { EngineConfig } from '../../src/engine.ts'
import type { Site } from '../site/server.ts'
import { BLOCK, MARKS, SECTION, sectionColour, startSite } from '../site/server.ts'
import { Agent } from '../helpers/api.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import type { LiveEngine } from '../helpers/in-process.ts'
import { startLiveEngine } from '../helpers/in-process.ts'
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

/** An engine with a default profile and a capture folder that does not exist yet. */
export async function setupCaptures(t: TestContext, config: Partial<EngineConfig> = {}): Promise<CaptureSetup> {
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

/** Checks everything on the picture of /long that ends inside of it. */
export function checkLongPage(image: Pixels, onScreen: OnScreen, options: { count: number; windowHeight: number; scale?: number }): void {
  const { count, windowHeight, scale = 1 } = options
  const at = (x: number, y: number): string => pixel(image, x * scale, y * scale)
  const wide = Math.floor(image.width / scale)
  const shown = Math.min(count, Math.floor(image.height / scale / SECTION))
  for (let n = 0; n < shown; n++) {
    const top = n * SECTION
    assert.equal(at(Math.floor(wide * 0.75), top + SECTION / 2), onScreen(sectionColour(n)), `section ${n}`)
    if (n % 2 === 0) assert.equal(at(70, top + 118), onScreen(MARKS.image), `the image of section ${n}`)
  }
  if (shown === count) {
    const late = (count - 2) * SECTION + (count % 2 === 0 ? 238 : 118)
    assert.equal(at(70, late), onScreen(MARKS.seen), 'the text that changes when it is seen')
  }
  // Once each, where a user sees them at the top of the page, over the full width.
  for (const x of [0, image.width - 1]) {
    assert.deepEqual(runs(image, x, onScreen(MARKS.fixed)), [[(windowHeight - 30) * scale, 30 * scale]])
    assert.deepEqual(runs(image, x, onScreen(MARKS.sticky)), [[SECTION * scale, 20 * scale]])
  }
}

/** Checks every row of a picture of /blocks in two columns, up to the last pixel. */
export function checkBlocks(image: Pixels, onScreen: OnScreen, scale: number): void {
  for (const x of [0, image.width - 1]) {
    let [wrong, first, last] = [0, 0, 0]
    let colours = ''
    for (let y = 0; y < image.height; y++) {
      const at = (y + 0.5) / scale / BLOCK
      // Where two blocks meet inside of a pixel, it has a colour in between.
      if (Math.abs(at - Math.round(at)) * BLOCK * scale < 1) continue
      const [actual, expected] = [pixel(image, x, y), onScreen(sectionColour(Math.floor(at)))]
      if (actual === expected) continue
      if (wrong === 0) [first, colours] = [y, `${actual}, expected ${expected}`]
      wrong++
      last = y
    }
    assert.equal(wrong, 0, `wrong rows in column ${x}: ${wrong} of ${image.height}, first ${first} (${colours}), last ${last}`)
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
