import type { FileHandle } from 'node:fs/promises'
import { mkdir, open, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { errorFields } from './errors.ts'
import { randomLetters } from './ids.ts'
import type { Step } from './jobs.ts'
import type { PageSize } from './lazy-content.ts'
import { loadLazyContent, pageSize } from './lazy-content.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { joinPngs } from './png.ts'
import { within } from './time.ts'

const RESTORE_LIMIT_MS = 1_000
const COPY_BYTES = 1024 * 1024
// The job has the deadline. The default for the caret changes styles in the page, which it can see.
const SHOT = { scale: 'device', caret: 'initial', timeout: 0 } as const

export type CaptureOptions =
  | { format: 'png'; fullPage: boolean }
  | { format: 'pdf'; paper: 'a4' | 'letter'; media: 'screen' | 'print' }

export interface Capture {
  format: CaptureOptions['format']
  /** Open and already without a name on the disk. Whoever has the capture closes it. */
  file: FileHandle
  size: number
  /** The page goes on below the end of the picture. */
  truncated: boolean
}

interface Tools {
  step: Step
  limits: Limits
  tmpDir: string
}

export async function capturePage(page: Page, options: CaptureOptions, { step, limits, tmpDir }: Tools): Promise<Capture> {
  const { format } = options
  const { left, top } = await step(() => pageSize(page))
  const back = format === 'png' && !options.fullPage ? { left, top } : { left: 0, top: 0 }
  await loadLazyContent(page, step, limits, back)

  const file = await openTempFile(tmpDir)
  try {
    if (format === 'png' && options.fullPage) {
      return { format, file, ...(await writeFullPage(page, step, limits, file)) }
    }
    const bytes =
      format === 'png'
        ? await step(() => page.screenshot(SHOT))
        : await printPdf(page, step, options)
    await file.writeFile(bytes)
    return { format, file, size: bytes.length, truncated: false }
  } catch (error) {
    await file.close()
    throw error
  }
}

/** A file that is gone when it is closed, even if the engine crashes before that. */
async function openTempFile(tmpDir: string): Promise<FileHandle> {
  const path = join(tmpDir, `capture-${randomLetters(12)}`)
  const file = await open(path, 'wx+', 0o600)
  await rm(path)
  return file
}

async function writeFullPage(
  page: Page,
  step: Step,
  limits: Limits,
  file: FileHandle,
): Promise<{ size: number; truncated: boolean }> {
  // A picture beyond the window takes the scrollbar away, which makes the page wider, and any change
  // in the page brings it back. Hidden, it stays away, so that all slices have the same width.
  const protocol = await step(() => page.context().newCDPSession(page))
  try {
    await step(() => protocol.send('Emulation.setScrollbarsHidden', { hidden: true }))
    let size = await step(() => pageSize(page))
    if (size.windowWidth > size.clientWidth) {
      // It goes with the next layout. This picture of one pixel makes one.
      await step(() => page.screenshot({ ...SHOT, fullPage: true, clip: { x: 0, y: 0, width: 1, height: 1 } }))
      size = await step(() => pageSize(page))
    }
    const height = Math.min(size.height, limits.maxCaptureHeight)
    const joined = await joinPngs(slices(page, step, { ...size, height }, limits.sliceHeight), file)
    return { size: joined.size, truncated: size.height > height }
  } finally {
    await restore(page, protocol.detach())
  }
}

/**
 * A picture in one piece can repeat the top of the page below 16,384 device pixels. That depends on
 * the graphics card, so every page is taken in slices.
 */
async function* slices(page: Page, step: Step, size: PageSize, sliceHeight: number): AsyncGenerator<Buffer> {
  const { width, scale } = size
  const tall = wholeSlice(sliceHeight, scale)
  let { height } = size
  for (let y = 0; y < height; y += tall) {
    // A page that got shorter ends the picture earlier.
    if (y > 0) height = Math.min(height, (await step(() => pageSize(page))).height)
    if (y >= height) return
    const clip = { x: 0, y, width, height: Math.min(tall, height - y) }
    yield await step(() => page.screenshot({ ...SHOT, fullPage: true, clip }))
  }
}

/** The height of a slice in CSS pixels. It ends between two device pixels, or a join would show. */
export function wholeSlice(devicePixels: number, scale: number): number {
  const most = Math.max(1, Math.floor(devicePixels / scale))
  for (let height = most; height > most / 2; height--) {
    const pixels = height * scale
    // The browser gives a scale such as 1.1 as 1.100000023841858.
    if (Math.abs(pixels - Math.round(pixels)) < 0.001) return height
  }
  return most
}

async function printPdf(page: Page, step: Step, { paper, media }: Extract<CaptureOptions, { format: 'pdf' }>): Promise<Buffer> {
  try {
    if (media === 'screen') await step(() => page.emulateMedia({ media }))
    return await step(() => page.pdf({ format: paper, printBackground: true }))
  } finally {
    if (media === 'screen') await restore(page, page.emulateMedia({ media: null }))
  }
}

/** Waits for a change to the page to be taken back, also after the job has ended. */
async function restore(page: Page, work: Promise<unknown>): Promise<void> {
  try {
    if (!(await within(work, RESTORE_LIMIT_MS))) log.warn('a page was not restored in time after a capture')
  } catch (error) {
    if (!page.isClosed()) log.warn('a page was not restored after a capture', errorFields(error))
  }
}

/** Returns the folder for saved captures and creates it if it is missing. */
export async function captureFolder(folder: string): Promise<string> {
  if (!isAbsolute(folder)) {
    throw new ApiError(
      'bad_request',
      'The capture folder in the settings is not a full path. Ask the user to choose another one or leave out "save".',
    )
  }
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw notSaved(error)
  }
  return folder
}

/** Copies a capture into the folder under a name that has nothing of the page or the caller in it. */
export async function saveCapture(
  { file, format, size }: Capture,
  folder: string,
  profileId: string,
  signal: AbortSignal,
): Promise<string> {
  const time = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
  const path = join(folder, `${time}Z_${profileId}_${randomLetters(6)}.${format}`)
  try {
    const target = await open(path, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(Math.min(size, COPY_BYTES))
      for (let at = 0; at < size; ) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(buffer, 0, buffer.length, at)
        await target.writeFile(buffer.subarray(0, bytesRead))
        at += bytesRead
      }
    } catch (error) {
      await rm(path, { force: true })
      throw error
    } finally {
      await target.close()
    }
  } catch (error) {
    signal.throwIfAborted()
    throw notSaved(error)
  }
  return path
}

function notSaved(error: unknown): ApiError {
  log.error('a capture was not saved', errorFields(error))
  return new ApiError(
    'internal',
    'The engine can not write to the capture folder. Ask the user to choose another one or leave out "save".',
  )
}
