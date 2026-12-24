import { execFile, execFileSync } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { basename, join, parse, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserContext, BrowserType, Dialog, Download, Page } from 'patchright'
import { errorFields } from '../errors.ts'
import { log } from '../log.ts'
import { within } from '../time.ts'
import type { BrowserDriver, BrowserSession, LaunchFailure, LaunchOptions } from './driver.ts'
import { LaunchError } from './driver.ts'
import { installBrowser } from './install.ts'

const SHOW_LIMIT_MS = 5_000
const SHOW_ONE_TAB_LIMIT_MS = 1_000
const OPEN_TAB_LIMIT_MS = 10_000
const CLOSE_TAB_LIMIT_MS = 5_000
const CLOSE_LIMIT_MS = 10_000
// How long the browser may take to end by itself after its last tab was closed.
const LAST_TAB_GRACE_MS = 500
// The longest file name that macOS and Linux take, in bytes.
const MAX_FILE_NAME = 255
const MAX_EXTENSION = 32

const PS_ARGUMENTS = ['-axww', '-o', 'pid=,args=']
const PS_OPTIONS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5_000 } as const

let loaded: { browsersDir: string; chromium: Promise<BrowserType> } | null = null

/** Patchright reads the browsers folder from the environment once, so it is set before the import. */
function loadChromium(browsersDir: string): Promise<BrowserType> {
  if (loaded) {
    if (loaded.browsersDir !== browsersDir) throw new Error('one browsers folder per process')
    return loaded.chromium
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir
  loaded = { browsersDir, chromium: import('patchright').then((module) => module.chromium) }
  return loaded.chromium
}

type ContextOptions = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>

/** Every setting the browser is started with. `downloadsPath` is where Patchright keeps its copies. */
export function launchSettings(
  options: LaunchOptions,
  downloadsPath: string,
): { userDataDir: string; settings: ContextOptions } {
  return {
    userDataDir: options.userDataDir,
    settings: {
      headless: false,
      viewport: null,
      // Off by default in Patchright. This browser holds logins and loads untrusted pages.
      chromiumSandbox: options.sandbox,
      // The engine closes the browser itself. A second close from Patchright's own signal
      // handlers would kill Chromium before it has written fresh cookies to disk.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      // Null keeps the settings of the system. Patchright would report a light theme, no reduced
      // motion and normal contrast on every computer.
      colorScheme: null,
      reducedMotion: null,
      forcedColors: null,
      contrast: null,
      // Its default is the system's temporary folder, where a copy would survive a crash.
      downloadsPath,
      // Chromium moves the caches of a profile in the platform's application data folder to another
      // place. There they would outlive the profile.
      args: [`--disk-cache-dir=${join(options.userDataDir, 'cache')}`],
      ...(options.keychain === 'system'
        ? { ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'] }
        : {}),
    },
  }
}

interface DriverOptions {
  browsersDir: string
  tmpDir: string
  /** Another server to download the browser from. For tests. */
  downloadHost?: string
}

export class PatchrightDriver implements BrowserDriver {
  readonly #browsersDir: string
  readonly #tmpDir: string
  readonly #downloadHost: string | undefined

  constructor(options: DriverOptions) {
    this.#browsersDir = options.browsersDir
    this.#tmpDir = options.tmpDir
    this.#downloadHost = options.downloadHost
  }

  async status(): Promise<{ installed: boolean }> {
    const executable = (await loadChromium(this.#browsersDir)).executablePath()
    // Patchright writes the marker last, so a half unpacked build does not count.
    const build = relative(this.#browsersDir, executable).split(sep)[0] ?? ''
    const marker = join(this.#browsersDir, build, 'INSTALLATION_COMPLETE')
    return { installed: existsSync(executable) && existsSync(marker) }
  }

  async install(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
    await mkdir(this.#tmpDir, { recursive: true, mode: 0o700 })
    await installBrowser({
      browsersDir: this.#browsersDir,
      tmpDir: this.#tmpDir,
      onProgress,
      signal,
      ...(this.#downloadHost === undefined ? {} : { downloadHost: this.#downloadHost }),
    })
  }

  async launch(options: LaunchOptions): Promise<PatchrightSession> {
    try {
      await access(options.userDataDir, constants.W_OK | constants.X_OK)
    } catch {
      // Chromium would report this as a profile that another browser uses.
      throw new LaunchError('profile_not_writable')
    }
    const chromium = await loadChromium(this.#browsersDir)
    await mkdir(this.#tmpDir, { recursive: true, mode: 0o700 })
    const downloadsPath = await mkdtemp(join(this.#tmpDir, 'downloads-'))
    const { userDataDir, settings } = launchSettings(options, downloadsPath)
    let context: BrowserContext
    try {
      context = await chromium.launchPersistentContext(userDataDir, settings)
    } catch (error) {
      await removeFolder(downloadsPath)
      throw new LaunchError(launchFailure(error))
    }
    return PatchrightSession.start(context, options, downloadsPath)
  }

  kill(userDataDir: string): void {
    const pid = findBrowserPidNow(userDataDir)
    if (pid !== null) killBrowser(pid)
  }
}

export class PatchrightSession implements BrowserSession {
  readonly context: BrowserContext
  readonly pid: number | null
  readonly #userDataDir: string
  readonly #downloadsDir: string
  readonly #ended: Promise<void>
  #gone = false
  readonly #saving = new Set<Promise<void>>()
  readonly #agentPages = new WeakSet<Page>()
  #onPopup: (opener: Page, popup: Page) => void = () => {}
  /** The last tab that was asked to close. Never rejects. */
  #closingTab: Promise<void> = Promise.resolve()
  #closing: Promise<void> | null = null

  private constructor(
    context: BrowserContext,
    ended: Promise<void>,
    pid: number | null,
    options: LaunchOptions,
    downloadsPath: string,
  ) {
    this.context = context
    this.pid = pid
    this.#userDataDir = options.userDataDir
    this.#downloadsDir = options.downloadsDir
    // The context reports its end a moment before the process is gone. A new browser on the same
    // folder must wait for the process.
    this.#ended = ended.then(async () => {
      await waitForExit(pid)
      this.#gone = true
      await removeFolder(downloadsPath)
    })
  }

  static async start(
    context: BrowserContext,
    options: LaunchOptions,
    downloadsPath: string,
  ): Promise<PatchrightSession> {
    // Listen before the first await, or an early end of the browser goes unnoticed.
    const ended = new Promise<void>((resolve) => context.once('close', () => resolve()))
    const downloads: Download[] = []
    const early = (download: Download): void => void downloads.push(download)
    context.on('download', early)
    // With no listener Patchright answers every dialog with "cancel" at once. A listener that does
    // nothing leaves the dialog on screen for the user.
    const quiet = (): void => {}
    context.on('dialog', quiet)
    const pid = await findBrowserPid(options.userDataDir)
    const session = new PatchrightSession(context, ended, pid, options, downloadsPath)
    context.off('download', early)
    context.on('download', (download) => session.#take(download))
    for (const download of downloads) session.#take(download)
    context.on('dialog', (dialog) => session.#answer(dialog))
    context.off('dialog', quiet)
    context.on('page', (page) => void session.#adopt(page))
    return session
  }

  async show(): Promise<void> {
    if (!(await within(this.#showAnyTab(), SHOW_LIMIT_MS))) throw new Error('the browser does not answer')
  }

  background(): Promise<void> {
    // The window stays where it is. A minimized window may stop drawing, which breaks captures.
    return Promise.resolve()
  }

  async openTab(): Promise<Page> {
    const opening = this.#newPage()
    if (!(await within(opening, OPEN_TAB_LIMIT_MS))) {
      opening.then((page) => page.close()).catch(() => {})
      throw new Error('the browser does not answer')
    }
    const page = await opening
    this.#agentPages.add(page)
    return page
  }

  closeTab(page: Page): Promise<void> {
    // One at a time. Two that look at once would each see the other's tab and leave none.
    const closing = this.#closingTab.then(async () => {
      if (!(await within(this.#closeTab(page), CLOSE_TAB_LIMIT_MS))) throw new Error('the tab does not close')
    })
    this.#closingTab = closing.catch(() => {})
    return closing
  }

  onPopup(listener: (opener: Page, popup: Page) => void): void {
    this.#onPopup = listener
  }

  close(): Promise<void> {
    this.#closing ??= this.#close()
    return this.#closing
  }

  kill(): void {
    // The process id may belong to another program by now.
    if (this.#gone) return
    const pid = this.pid ?? findBrowserPidNow(this.#userDataDir)
    if (pid !== null) killBrowser(pid)
  }

  onClosed(listener: () => void): void {
    void this.#ended.then(listener)
  }

  async #showAnyTab(): Promise<void> {
    // One crashed tab says nothing about the browser.
    for (const page of this.context.pages().reverse()) {
      try {
        if (await within(page.bringToFront(), SHOW_ONE_TAB_LIMIT_MS)) return
      } catch {
        // The next tab may work.
      }
    }
    await this.#newPage()
  }

  async #newPage(): Promise<Page> {
    // Closing the last tab normally ends the browser. Asking a dying browser for a tab is a race.
    if (this.context.pages().length === 0) await within(this.#ended, LAST_TAB_GRACE_MS)
    return this.context.newPage()
  }

  async #closeTab(page: Page): Promise<void> {
    if (page.isClosed() || this.#closing) return
    if (this.context.pages().every((other) => other === page)) await this.context.newPage()
    await page.close()
  }

  async #adopt(page: Page): Promise<void> {
    const opener = await page.opener()
    if (!opener || !this.#agentPages.has(opener)) return
    this.#agentPages.add(page)
    this.#onPopup(opener, page)
  }

  #answer(dialog: Dialog): void {
    const page = dialog.page()
    // In a tab of the user the dialog stays on screen for the user.
    if (!page || !this.#agentPages.has(page)) return
    // The question whether to leave a page is the one that blocks a navigation when it is dismissed.
    const answered = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
    answered.catch((error: unknown) => {
      if (!page.isClosed()) log.warn('a dialog was not answered', errorFields(error))
    })
  }

  #take(download: Download): void {
    if (this.#agentPages.has(download.page())) this.#cancel(download)
    else this.#save(download)
  }

  #cancel(download: Download): void {
    void (async () => {
      await download.cancel()
      // A small file can be complete before it is cancelled. The browser removes the others itself.
      if ((await download.failure()) === null) await download.delete()
    })().catch((error: unknown) => {
      if (!this.#closing) log.warn('a download was not removed', errorFields(error))
    })
  }

  async #close(): Promise<void> {
    // Patchright deletes its copy of a download when the browser closes.
    await within(Promise.allSettled(this.#saving), 1_000)
    // Exactly one close per browser: a second one makes Patchright kill Chromium.
    const closed = this.context.close().catch((error: unknown) => {
      log.warn('closing the browser failed', errorFields(error))
    })
    if (!(await within(closed, CLOSE_LIMIT_MS))) {
      log.warn('the browser did not close in time and is killed', { pid: this.pid })
      this.kill()
    }
    await this.#ended
  }

  #save(download: Download): void {
    void (async () => {
      // Null means the download finished. Anything else was cancelled or failed in the browser,
      // where the user sees it.
      if ((await download.failure()) !== null) return
      const saving = saveDownload(download, this.#downloadsDir)
      this.#saving.add(saving)
      await saving.finally(() => this.#saving.delete(saving))
    })().catch((error: unknown) => log.warn('a download was not saved', errorFields(error)))
  }
}

async function saveDownload(download: Download, folder: string): Promise<void> {
  await mkdir(folder, { recursive: true })
  await download.saveAs(await reserveFile(folder, download.suggestedFilename()))
}

/** Creates an empty file under a free name, so two downloads can't pick the same one. */
export async function reserveFile(folder: string, suggested: string): Promise<string> {
  // The site chose this name. Only a plain file name may reach the path.
  const safe = suggested.replace(/[/\\\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '_') || 'download'
  const parsed = parse(safe)
  const { name, ext } = Buffer.byteLength(parsed.ext) > MAX_EXTENSION ? { name: safe, ext: '' } : parsed
  for (let n = 0; ; n++) {
    const end = n === 0 ? ext : ` (${n})${ext}`
    const file = join(folder, cutToBytes(name, MAX_FILE_NAME - Buffer.byteLength(end)) + end)
    try {
      await (await open(file, 'wx')).close()
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/** Cuts a text to a size in UTF-8 without splitting a character. */
function cutToBytes(text: string, limit: number): string {
  let size = 0
  let end = 0
  for (const character of text) {
    size += Buffer.byteLength(character)
    if (size > limit) break
    end += character.length
  }
  return text.slice(0, end)
}

/** Patchright gives no process id for a persistent context, so it is looked up. */
async function findBrowserPid(userDataDir: string): Promise<number | null> {
  try {
    return foundPid((await promisify(execFile)('ps', PS_ARGUMENTS, PS_OPTIONS)).stdout, userDataDir)
  } catch (error) {
    log.warn('the process list was not read', errorFields(error))
    return null
  }
}

/** The same without a pause, for the moments before the engine ends. */
function findBrowserPidNow(userDataDir: string): number | null {
  try {
    return foundPid(execFileSync('ps', PS_ARGUMENTS, PS_OPTIONS), userDataDir)
  } catch (error) {
    log.warn('the process list was not read', errorFields(error))
    return null
  }
}

function foundPid(psOutput: string, userDataDir: string): number | null {
  const pid = parseBrowserPid(psOutput, userDataDir)
  if (pid === null) log.warn('the browser process was not found', { profileId: basename(userDataDir) })
  return pid
}

export function parseBrowserPid(psOutput: string, userDataDir: string): number | null {
  const flag = '--user-data-dir='
  // Helper processes of the browser carry the same folder and a --type.
  const browsers = psOutput
    .split('\n')
    .map((line) => `${line} `)
    .filter((line) => line.includes(flag) && !line.includes(' --type='))
  const exact = browsers.find((line) => line.includes(`${flag}${userDataDir} `))
  if (exact !== undefined) return Number.parseInt(exact, 10)
  // Without a UTF-8 locale ps does not print an ë in the path as it is. The last folder is the
  // profile id and always ASCII. Two matches can only be a copied data folder, and a guess could
  // end the wrong browser.
  const similar = browsers.filter((line) =>
    line.slice(line.indexOf(flag)).includes(`${sep}${basename(userDataDir)} `),
  )
  return similar.length === 1 ? Number.parseInt(similar[0] ?? '', 10) : null
}

function killBrowser(pid: number): void {
  // Patchright starts the browser as the leader of its own process group.
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL')
      return
    } catch {
      // No such group, or the process has just ended.
    }
  }
}

async function removeFolder(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true })
  } catch (error) {
    log.warn('a temporary folder was not removed', errorFields(error))
  }
}

async function waitForExit(pid: number | null): Promise<void> {
  if (pid === null) return
  while (isAlive(pid)) await sleep(20)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function launchFailure(error: unknown): LaunchFailure {
  const message = error instanceof Error ? error.message : ''
  if (/existing browser session|ProcessSingleton|SingletonLock/i.test(message)) return 'profile_in_use'
  if (/no usable sandbox|chromium sandboxing failed/i.test(message)) return 'sandbox'
  if (/missing dependencies|shared librar/i.test(message)) return 'missing_libraries'
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  return 'unknown'
}
