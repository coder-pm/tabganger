import type { FileHandle } from 'node:fs/promises'
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, JSHandle, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { onReplacedDocument } from './browser/replaced-documents.ts'
import { errorFields } from './errors.ts'
import type { PassChallenge } from './handoff.ts'
import { randomLetters } from './ids.ts'
import type { Line, Step } from './jobs.ts'
import { unlessAborted } from './jobs.ts'
import { loadLazyContent, pageSize } from './lazy-content.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { joinPngs } from './png.ts'
import type { Pointer } from './pointer.ts'
import { restore } from './restore.ts'
import { within } from './time.ts'

/** A page that goes away or a tab that closes fails the browser calls a moment before the news arrives. */
const NEWS_MS = 250
/** How long a picture may take to end that nobody waits for any more. */
const LEFTOVER_LIMIT_MS = 5_000
/** How long the page that comes next may take to show up. */
const LEAVING_LIMIT_MS = 5_000
const COPY_BYTES = 1024 * 1024
const LEFTOVER_FILE_AGE_MS = 60 * 60_000
const PART_NAME = /^\..+Z_p_[a-z2-7]{12}_[a-z2-7]{6}\.(png|pdf)\.part$/

export type CaptureOptions =
  | { format: 'png'; fullPage: boolean }
  | { format: 'pdf'; paper: 'a4' | 'letter'; media: 'screen' | 'print' }

export interface Capture {
  format: CaptureOptions['format']
  /** Open and already without a name on the disk. Whoever has the capture closes it. */
  file: FileHandle
  size: number
  /** The page goes on below or beside the end of the picture. */
  truncated: boolean
}

interface Tools {
  step: Step
  limits: Limits
  tmpDir: string
  /** For the part of a capture that takes much memory. */
  line: Line
  passChallenge: PassChallenge
}

export async function capturePage(pointer: Pointer, options: CaptureOptions, { step, limits, tmpDir, line, passChallenge }: Tools): Promise<Capture> {
  const { page } = pointer
  const { format } = options
  const change = new AbortController()
  const endReplaced = onReplacedDocument(page, {
    came: ({ isMain }) => {
      if (isMain) change.abort(pageChanged())
    },
  })
  let last: Promise<unknown> = Promise.resolve()
  /** Also ends when the tab goes to another page. A picture of two pages would look like one. */
  const samePage: Step = (work) =>
    step(() => {
      change.signal.throwIfAborted()
      const running = work()
      last = running
      return unlessAborted(running, change.signal)
    })
  let protocol: CDPSession | undefined
  let file: FileHandle | undefined
  try {
    const session = await step(() => page.context().newCDPSession(page))
    protocol = session
    // The event of the browser library also comes when only the fragment of the address changes.
    session.on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId === undefined) change.abort(pageChanged())
    })
    await samePage(() => session.send('Page.enable'))
    const document = await documentOf(session, samePage)
    const { left, top } = await samePage(() => pageSize(page))
    const back = format === 'png' && !options.fullPage ? { left, top } : { left: 0, top: 0 }
    await loadLazyContent(pointer, samePage, limits, back, passChallenge)

    const target = await openTempFile(tmpDir)
    file = target
    return await line.run(samePage, async () => {
      try {
        let written = { size: 0, truncated: false }
        if (format === 'png' && options.fullPage) {
          written = await writeFullPage(page, session, samePage, limits, target)
        } else {
          const bytes = format === 'png' ? await takePicture(session, samePage) : await printPdf(page, samePage, options)
          await target.writeFile(bytes)
          written.size = bytes.length
        }
        // The page can have left just before the end, and the news of that comes later. The first answer
        // makes sure that the browser knows. It then holds back the second one until the next page is there.
        for (let n = 0; n < 2; n++) if ((await documentOf(session, samePage)) !== document) throw pageChanged()
        return { format, file: target, ...written }
      } catch (error) {
        // The next work on the tab must not start beside what is left of this one. After these errors
        // there is no next work on the page, and what is left may never end.
        const over = error instanceof ApiError && ['page_changed', 'tab_not_found', 'browser_ended', 'timeout'].includes(error.code)
        if (!over) await within(last.catch(() => {}), LEFTOVER_LIMIT_MS)
        throw error
      }
    })
  } catch (error) {
    await file?.close()
    if (!(error instanceof ApiError)) await samePage(() => sleep(NEWS_MS))
    throw error
  } finally {
    endReplaced()
    // This also brings the scrollbars back.
    if (protocol) await restore(page, protocol.detach())
  }
}

/** The browser's own id of what the main frame shows. A page that is on its way to another one has none. */
async function documentOf(protocol: CDPSession, step: Step): Promise<string | null> {
  let id: string | null = null
  // Asked inside of the step: one that throws at once would leave the failure of the question to nobody.
  await step(() => {
    const asking = protocol.send('Page.getFrameTree').then(({ frameTree }) => {
      id = frameTree.frame.loaderId
    })
    return within(asking, LEAVING_LIMIT_MS)
  })
  return id
}

function pageChanged(): ApiError {
  return new ApiError(
    'page_changed',
    'The page went to another address or loaded a new document during the capture. Read the address of the tab, then try again.',
  )
}

/** A file that is gone when it is closed, even if the engine crashes before that. */
async function openTempFile(tmpDir: string): Promise<FileHandle> {
  const path = join(tmpDir, `capture-${randomLetters(12)}`)
  const file = await open(path, 'wx+', 0o600)
  await rm(path)
  return file
}

/** In the pixels of a window without zoom. The browser takes the clip of a picture in these. */
interface Clip {
  x: number
  y: number
  width: number
  height: number
}

/** A picture of the part, or of what the window shows. */
async function takePicture(protocol: CDPSession, step: Step, clip?: Clip): Promise<Buffer> {
  const part = clip ? { captureBeyondViewport: true, clip: { ...clip, scale: 1 } } : {}
  const { data } = await step(() => protocol.send('Page.captureScreenshot', { format: 'png', ...part }))
  return Buffer.from(data, 'base64')
}

/** The size of the page in device pixels. */
async function measure(protocol: CDPSession, step: Step): Promise<{ width: number; height: number; zoom: number }> {
  const { contentSize, cssVisualViewport } = await step(() => protocol.send('Page.getLayoutMetrics'))
  return { width: contentSize.width, height: contentSize.height, zoom: cssVisualViewport.zoom ?? 1 }
}

async function writeFullPage(
  page: Page,
  protocol: CDPSession,
  step: Step,
  limits: Limits,
  file: FileHandle,
): Promise<{ size: number; truncated: boolean }> {
  // A picture beyond the window takes the scrollbar away, which makes the page wider, and any change
  // in the page brings it back. Hidden, it stays away, so that all slices have the same width.
  await step(() => protocol.send('Emulation.setScrollbarsHidden', { hidden: true }))
  const { windowWidth, windowHeight, scale } = await step(() => pageSize(page))
  const { zoom } = await measure(protocol, step)
  // The scrollbar goes with the next layout. This picture makes one. It has the size of the window,
  // because after a smaller one the browser can leave a part of the next picture empty.
  await takePicture(protocol, step, { x: 0, y: 0, width: windowWidth * zoom, height: windowHeight * zoom })

  const whole = await measure(protocol, step)
  const width = Math.min(whole.width, Math.round(limits.maxCaptureWidth * scale))
  const height = Math.min(whole.height, Math.round(limits.maxCaptureHeight * scale))
  const joined = await joinPngs(slices(protocol, step, { width, height, screenScale: scale / zoom }, limits), file)
  return { size: joined.size, truncated: whole.width > width || whole.height > height }
}

/**
 * A picture in one piece can repeat the top of the page below 16,384 device pixels. That depends on
 * the graphics card, so every page is taken in slices. A wide page gets lower ones, because a picture
 * with too many pixels has empty parts.
 */
async function* slices(
  protocol: CDPSession,
  step: Step,
  { width, height, screenScale }: { width: number; height: number; screenScale: number },
  limits: Limits,
): AsyncGenerator<Buffer> {
  const tall = wholeSlice(Math.min(limits.sliceHeight, limits.slicePixels / width), screenScale)
  let end = height / screenScale
  for (let y = 0; y < end; y += tall) {
    // A page that got shorter ends the picture earlier.
    if (y > 0) end = Math.min(end, (await measure(protocol, step)).height / screenScale)
    if (y >= end) return
    yield await takePicture(protocol, step, { x: 0, y, width: width / screenScale, height: Math.min(tall, end - y) })
  }
}

/** The height of a slice in the pixels of a clip. It ends between two device pixels, or a join would show. */
export function wholeSlice(devicePixels: number, scale: number): number {
  const most = Math.max(1, Math.floor(devicePixels / scale))
  for (let height = most; height > most / 2; height--) {
    const pixels = height * scale
    // The browser gives a scale such as 1.1 as 1.100000023841858.
    if (Math.abs(pixels - Math.round(pixels)) < 0.001) return height
  }
  return most
}

/** How much wider the elements that are taken from their place may make a page, as a part of its width. */
const WIDER_AT_MOST = 0.05

/** Lives in the page while it is printed, apart from the scripts of the page. */
interface InPlace {
  /** Gives every element its own inline position back. */
  putBack(): void
}

/**
 * Takes the elements that stay in place while the page scrolls out of their place, or the browser would print them on
 * every page. An element can be a form, whose fields take the place of its own properties, so those are read from the
 * prototypes.
 *
 * One that would make the page much wider that way, or that lies beside the window such as a closed menu, is put back
 * at once. The browser would print the whole page smaller. The width alone does not show it at the side to which the
 * page can not scroll.
 */
const TAKE_FROM_PLACE = `(() => {
  const all = (tree) => [...(tree === document ? Document : DocumentFragment).prototype.querySelectorAll.call(tree, '*')]
  const page = Reflect.get(Document.prototype, 'documentElement', document)
  const pageWidth = () => Reflect.get(Element.prototype, 'scrollWidth', page)
  const isBeside = (element) => {
    const { left, right, width, height } = Element.prototype.getBoundingClientRect.call(element)
    // One without a width or without a height can have content that shows.
    return width > 0 && height > 0 && (right <= 0 || left >= Reflect.get(Element.prototype, 'clientWidth', page))
  }
  // The document and every open shadow root in it.
  const trees = [document]
  const found = []
  for (const tree of trees) for (const element of all(tree)) {
    const root = Reflect.get(Element.prototype, 'shadowRoot', element)
    if (root) trees.push(root)
    const kind = [HTMLElement, SVGElement, MathMLElement].find((kind) => element instanceof kind)
    if (!kind || getComputedStyle(element).position !== 'fixed') continue
    const style = Reflect.get(kind.prototype, 'style', element)
    const hadStyle = Element.prototype.hasAttribute.call(element, 'style')
    found.push({ element, style, hadStyle, value: style.getPropertyValue('position'), priority: style.getPropertyPriority('position') })
  }
  const putBack = ({ element, style, hadStyle, value, priority }) => {
    if (value === '') style.removeProperty('position')
    else style.setProperty('position', value, priority)
    // Read before it is removed. The browser writes the attribute only when it is read, and would leave an empty one.
    if (!hadStyle && Element.prototype.getAttribute.call(element, 'style') === '') Element.prototype.removeAttribute.call(element, 'style')
  }
  const changed = []
  // A bar often has content that sticks out of it by a few pixels. The print is smaller by as much, which is hard to see.
  const widest = pageWidth() * ${1 + WIDER_AT_MOST}
  for (const one of found) {
    one.style.setProperty('position', 'absolute', 'important')
    if (pageWidth() > widest || isBeside(one.element)) {
      putBack(one)
      continue
    }
    changed.push(one)
  }
  return { putBack: () => changed.forEach(putBack) }
})()`

async function printPdf(page: Page, step: Step, { paper, media }: Extract<CaptureOptions, { format: 'pdf' }>): Promise<Buffer> {
  // Kept from the moment it is asked for. The call can end before the page has answered.
  let taking: Promise<JSHandle<InPlace>> | undefined
  try {
    if (media === 'screen') {
      await step(() => page.emulateMedia({ media }))
      await step(() => (taking = page.evaluateHandle<InPlace>(TAKE_FROM_PLACE)))
    }
    return await step(() => page.pdf({ format: paper, printBackground: true }))
  } finally {
    if (media === 'screen') {
      // At the same time, so that a page that does not answer is waited for once.
      await Promise.all([
        taking && restore(page, taking.then((inPlace) => putBack(inPlace))),
        restore(page, page.emulateMedia({ media: null })),
      ])
    }
  }
}

async function putBack(inPlace: JSHandle<InPlace>): Promise<void> {
  try {
    await inPlace.evaluate((inPlace) => inPlace.putBack())
  } finally {
    inPlace.dispose().catch(() => {})
  }
}

/** Returns the folder for saved captures. Creates it if it is missing and tries whether it can be written. */
export async function captureFolder(folder: string, dataDir: string): Promise<string> {
  if (!isAbsolute(folder)) {
    throw new ApiError(
      'bad_request',
      'The capture folder in the settings is not a full path. Ask the user to choose another one or leave out "save".',
    )
  }
  if (await isInside(folder, dataDir)) {
    throw new ApiError(
      'bad_request',
      'The capture folder is inside the data folder of the engine. Ask the user to choose another one or leave out "save".',
    )
  }
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    // The permissions alone do not tell. The system can refuse a program or have the disk read only.
    const probe = partPath(join(folder, captureName('p_aaaaaaaaaaaa', 'png')))
    await (await open(probe, 'wx', 0o600)).close()
    await rm(probe)
  } catch (error) {
    log.warn('the capture folder can not be written', errorFields(error))
    throw new ApiError(
      'bad_request',
      'The engine can not write to the capture folder. Ask the user to choose another one or leave out "save".',
    )
  }
  return folder
}

/** Whether a folder, which may not exist yet, is another one or inside of it. Follows links. */
export async function isInside(folder: string, other: string): Promise<boolean> {
  const { dev, ino } = await stat(other)
  // The numbers and not the names, because a disk can take two spellings for the same folder.
  for (let path = await realFolder(folder); ; path = dirname(path)) {
    const one = await stat(path)
    if (one.dev === dev && one.ino === ino) return true
    if (path === dirname(path)) return false
  }
}

/** The real path of the folder or, when it is missing, of the nearest one above it. */
async function realFolder(folder: string): Promise<string> {
  for (let path = folder; ; path = dirname(path)) {
    try {
      return await realpath(path)
    } catch (error) {
      if (path === dirname(path)) throw error
    }
  }
}

/** A name that has nothing of the page or the caller in it. */
function captureName(profileId: string, format: Capture['format']): string {
  const time = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
  return `${time}Z_${profileId}_${randomLetters(6)}.${format}`
}

/** Where a file is until it is complete. */
function partPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.part`)
}

/** Copies a capture into the folder. The file has its name only once it is complete. */
export async function saveCapture(
  { file, format, size }: Capture,
  folder: string,
  profileId: string,
  signal: AbortSignal,
): Promise<string> {
  const path = join(folder, captureName(profileId, format))
  const part = partPath(path)
  try {
    await removeLeftovers(folder)
    const target = await open(part, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(Math.min(size, COPY_BYTES))
      for (let at = 0; at < size; ) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(buffer, 0, buffer.length, at)
        await target.writeFile(buffer.subarray(0, bytesRead))
        at += bytesRead
      }
      signal.throwIfAborted()
      await target.close()
      await giveName(part, path)
    } catch (error) {
      await target.close()
      await rm(part, { force: true })
      throw error
    }
  } catch (error) {
    signal.throwIfAborted()
    log.error('a capture was not saved', errorFields(error))
    throw new ApiError(
      'internal',
      'The engine can not write to the capture folder. Ask the user to choose another one or leave out "save".',
    )
  }
  return path
}

/** Gives a complete file its final name. Fails if there is a file with that name. */
export async function giveName(part: string, path: string, addName = link): Promise<void> {
  try {
    await addName(part, path)
  } catch (error) {
    // Some disks, such as exFAT, have no second names for a file.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (await exists(path))) throw error
    return rename(part, path)
  }
  await rm(part)
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false)
}

/** What an engine left behind that was killed while it saved. */
async function removeLeftovers(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    if (!PART_NAME.test(name)) continue
    const path = join(folder, name)
    try {
      if ((await lstat(path)).mtimeMs < Date.now() - LEFTOVER_FILE_AGE_MS) await rm(path, { force: true })
    } catch (error) {
      log.warn('a file left in the capture folder was not removed', errorFields(error))
    }
  }
}
