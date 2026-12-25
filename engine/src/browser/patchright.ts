import { execFile, execFileSync } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { basename, join, parse, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserContext, BrowserType, CDPSession, Dialog, Download, Frame, Page } from 'patchright'
import { errorFields } from '../errors.ts'
import { unlessAborted } from '../jobs.ts'
import { log } from '../log.ts'
import { within } from '../time.ts'
import type { BrowserDriver, BrowserSession, LaunchFailure, LaunchOptions } from './driver.ts'
import { LaunchError } from './driver.ts'
import { keepFrameSessions } from './frame-sessions.ts'
import type { Identity } from './identity.ts'
import { readIdentity } from './identity.ts'
import { installBrowser } from './install.ts'

const SHOW_LIMIT_MS = 5_000
const SHOW_ONE_TAB_LIMIT_MS = 1_000
const OPEN_TAB_LIMIT_MS = 10_000
const CLOSE_TAB_LIMIT_MS = 5_000
const CLOSE_LIMIT_MS = 10_000
// How long the browser may take to end by itself after its last tab was closed. On macOS it goes on
// without a window, so the session closes it then.
const LAST_TAB_GRACE_MS = 500
// How long the start may take that only reads what the browser says about itself.
const IDENTITY_LIMIT_MS = 15_000
// The longest file name that macOS and Linux take, in bytes.
const MAX_FILE_NAME = 255
const MAX_EXTENSION = 32

const PS_ARGUMENTS = ['-axww', '-o', 'pid=,ppid=,args=']
const PS_OPTIONS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5_000 } as const

/**
 * What Patchright says of a frame in the process of its parent. The other two come when the frame has just moved on
 * and its last target is gone. The next move is reported too.
 */
const NO_OWN_TARGET = /does not have a separate CDP session|No target with given id found|Target page, context or browser has been closed/

interface Library {
  browsersDir: string
  chromium: Promise<BrowserType>
  /** The file of the browser, once the library has said it. */
  executable: string | null
}

let loaded: Library | null = null

/** Patchright reads the browsers folder from the environment once, so it is set before the import. */
function loadChromium(browsersDir: string): Promise<BrowserType> {
  if (loaded) {
    if (loaded.browsersDir !== browsersDir) throw new Error('one browsers folder per process')
    return loaded.chromium
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir
  const library: Library = {
    browsersDir,
    chromium: import('patchright').then(({ chromium }) => {
      library.executable = chromium.executablePath()
      return chromium
    }),
    executable: null,
  }
  loaded = library
  return library.chromium
}

type ContextOptions = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>

/**
 * Every setting the browser is started with. `downloadsPath` is where Patchright keeps its copies.
 * `userAgent` is what the browser says in place of its own.
 */
export function launchSettings(
  options: LaunchOptions,
  downloadsPath: string,
  userAgent?: string,
): { userDataDir: string; settings: ContextOptions } {
  const { headless } = options
  const ignoreDefaultArgs = [
    ...(options.keychain === 'system' ? ['--use-mock-keychain', '--password-store=basic'] : []),
    // Patchright adds it without a window. Pages lay out with scrollbars, as they do with a window.
    ...(headless ? ['--hide-scrollbars'] : []),
  ]
  return {
    userDataDir: options.userDataDir,
    settings: {
      headless,
      // Without it Patchright starts the headless shell, another browser that is not installed.
      ...(headless ? { channel: 'chromium' } : {}),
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
      args: [
        `--disk-cache-dir=${join(options.userDataDir, 'cache')}`,
        // Without a window the screen would be 800 by 600.
        ...(headless ? ['--screen-info={1440x900}'] : []),
        // Only this switch reaches every kind of worker.
        ...(userAgent === undefined ? [] : [`--user-agent=${userAgent}`]),
      ],
      ...(ignoreDefaultArgs.length > 0 ? { ignoreDefaultArgs } : {}),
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
  /** What the browser would say with a window. Never rejects. Null until a start without one needs it. */
  #identity: Promise<Identity | null> | null = null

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
    const identity = options.headless ? await this.#windowIdentity(chromium, options) : null
    const downloadsPath = await mkdtemp(join(this.#tmpDir, 'downloads-'))
    const { userDataDir, settings } = launchSettings(options, downloadsPath, identity?.userAgent)
    let context: BrowserContext
    try {
      context = await chromium.launchPersistentContext(userDataDir, settings)
    } catch (error) {
      await removeFolder(downloadsPath)
      throw new LaunchError(launchFailure(error))
    }
    return PatchrightSession.start(context, options, downloadsPath, identity)
  }

  kill(userDataDir: string): void {
    const pid = findBrowserPidNow(userDataDir)
    if (pid !== null) killBrowser(pid)
  }

  /** Read once for all profiles. After a failure the next start tries again. */
  #windowIdentity(chromium: BrowserType, options: LaunchOptions): Promise<Identity | null> {
    this.#identity ??= this.#readIdentity(chromium, options).catch((error: unknown) => {
      log.warn('the user agent of a browser with a window was not read, pages see HeadlessChrome', errorFields(error))
      this.#identity = null
      return null
    })
    return this.#identity
  }

  /** Starts the browser for a moment with a folder of its own. */
  async #readIdentity(chromium: BrowserType, options: LaunchOptions): Promise<Identity> {
    const folder = await mkdtemp(join(this.#tmpDir, 'identity-'))
    // The folder is thrown away, so the keychain of the system stays out of it.
    const { settings } = launchSettings({ ...options, userDataDir: folder, keychain: 'mock' }, folder)
    const reading = (async () => {
      const context = await chromium.launchPersistentContext(folder, { ...settings, timeout: IDENTITY_LIMIT_MS })
      try {
        keepSessionsOf(context)
        return await readIdentity(context, folder)
      } finally {
        await context.close()
      }
    })()
    try {
      if (!(await within(reading, IDENTITY_LIMIT_MS))) {
        // Its end lets the reading fail, which closes what is left.
        this.kill(folder)
        await within(reading.catch(() => {}), CLOSE_LIMIT_MS)
        throw new Error('the browser does not answer')
      }
      const identity = await reading
      if (!identity) throw new Error('the browser did not say everything')
      return identity
    } finally {
      await removeFolder(folder)
    }
  }
}

export class PatchrightSession implements BrowserSession {
  readonly context: BrowserContext
  readonly pid: number | null
  readonly hasWindow: boolean
  readonly #userDataDir: string
  readonly #downloadsDir: string
  readonly #ended: Promise<void>
  /** Fires when the browser process is gone. */
  readonly #gone = new AbortController()
  readonly #saving = new Set<Promise<void>>()
  readonly #agentPages = new WeakSet<Page>()
  /** The browser's own ids of the tabs of agents, with those of tabs that have just opened. */
  readonly #agentTargets = new Set<string>()
  /** The tabs of agents by the same ids. */
  readonly #pages = new Map<string, Page>()
  /** For a tab that a page has opened, the tab of that page. */
  readonly #openers = new Map<string, Page>()
  /** The same for the tabs that are still on their way to the listener. */
  readonly #arriving = new Map<string, Page>()
  /** For a new tab, settles when it is known whether it belongs to an agent. Never rejects. */
  readonly #adopting = new WeakMap<Page, Promise<void>>()
  #onPopup: (opener: Page | null, popup: Page) => void = () => {}
  /** Tabs that were asked to close. */
  readonly #leaving = new WeakSet<Page>()
  /** The last look for the last tab. Never rejects. */
  #replacing: Promise<void> = Promise.resolve()
  #closing: Promise<void> | null = null
  /** How many new tabs were asked for and have not come yet. */
  #opening = 0
  /** How many downloads run or are being saved. */
  #downloading = 0
  /** Speaks with the browser itself. Null when it does not answer that way. */
  #browser: CDPSession | null = null
  /** What pages are told about the browser. Null when they see it as it is. */
  readonly #identity: Identity | null
  /** For each tab, settles when its page has the identity. Never rejects. */
  readonly #identified = new WeakMap<Page, Promise<void>>()
  /** The same for frames, with the session that holds it. Null for a frame that the session of its page covers. */
  readonly #identifiedFrames = new WeakMap<Frame, Promise<CDPSession | null>>()

  private constructor(
    context: BrowserContext,
    ended: Promise<void>,
    pid: number | null,
    options: LaunchOptions,
    downloadsPath: string,
    identity: Identity | null,
  ) {
    this.context = context
    this.#identity = identity
    this.pid = pid
    this.hasWindow = !options.headless
    this.#userDataDir = options.userDataDir
    this.#downloadsDir = options.downloadsDir
    // The context reports its end a moment before the process is gone. A new browser on the same
    // folder must wait for the process.
    this.#ended = ended.then(async () => {
      await waitForExit(pid)
      this.#gone.abort(new Error('the browser has ended'))
      await removeFolder(downloadsPath)
    })
  }

  static async start(
    context: BrowserContext,
    options: LaunchOptions,
    downloadsPath: string,
    identity: Identity | null,
  ): Promise<PatchrightSession> {
    keepSessionsOf(context)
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
    const session = new PatchrightSession(context, ended, pid, options, downloadsPath, identity)
    await Promise.race([session.#watchTargets(), ended])
    context.off('download', early)
    context.on('download', (download) => void session.#take(download))
    for (const download of downloads) void session.#take(download)
    context.on('dialog', (dialog) => void session.#answer(dialog))
    context.off('dialog', quiet)
    for (const page of context.pages()) session.#watchEnd(page)
    // The only tab can be gone already.
    void session.#endWithoutTab()
    context.on('page', (page) => {
      void session.#identify(page)
      session.#watchEnd(page)
      session.#adopting.set(
        page,
        session.#adopt(page).catch((error: unknown) => log.warn('a new tab was not looked at', errorFields(error))),
      )
    })
    await Promise.race([Promise.all(context.pages().map((page) => session.#identify(page))), ended])
    return session
  }

  async show(): Promise<void> {
    if (!(await within(this.#unlessGone(this.#showAnyTab()), SHOW_LIMIT_MS))) throw new Error('the browser does not answer')
  }

  async showTab(page: Page): Promise<void> {
    if (!(await within(this.#unlessGone(page.bringToFront()), SHOW_LIMIT_MS))) throw new Error('the tab does not answer')
  }

  background(): Promise<void> {
    // The window stays where it is. A minimized window may stop drawing, which breaks captures.
    return Promise.resolve()
  }

  async openTab(): Promise<Page> {
    // Asked for a tab while it ends, the browser library never answers.
    const opening = this.#unlessGone(this.#openAgentTab())
    if (!(await within(opening, OPEN_TAB_LIMIT_MS))) {
      opening.then((page) => page.close()).catch(() => {})
      throw new Error('the browser does not answer')
    }
    return opening
  }

  async closeTab(page: Page): Promise<void> {
    if (page.isClosed() || this.#closing) return
    // One look at a time. Two at once would each count on the other's tab and leave none. The closes
    // themselves run side by side, because a page that hangs takes a while.
    const replaced = this.#replacing.then(async () => {
      if (!(await within(this.#replaceLastTab(page), CLOSE_TAB_LIMIT_MS))) throw new Error('the browser does not answer')
    })
    this.#replacing = replaced.catch(() => {})
    await replaced
    if (this.#closing) return
    if (!(await within(page.close(), CLOSE_TAB_LIMIT_MS))) throw new Error('the tab does not close')
  }

  onPopup(listener: (opener: Page | null, popup: Page) => void): void {
    this.#onPopup = listener
  }

  isOpening(page: Page): boolean {
    return [...this.#arriving.values()].includes(page)
  }

  close(): Promise<void> {
    this.#closing ??= this.#close()
    return this.#closing
  }

  kill(): void {
    // The process id may belong to another program by now.
    if (this.#gone.signal.aborted) return
    const pid = this.pid ?? findBrowserPidNow(this.#userDataDir)
    if (pid !== null) killBrowser(pid)
  }

  onClosed(listener: () => void): void {
    void this.#ended.then(listener)
  }

  /** Gives a page the identity once. It stays when the tab goes to another site. */
  #identify(page: Page): Promise<void> {
    const identity = this.#identity
    if (!identity) return Promise.resolve()
    const known = this.#identified.get(page)
    if (known) return known
    const identified = this.#sendIdentity(page, identity).then(
      () => {},
      (error: unknown) => {
        if (!page.isClosed()) this.#warnOfIdentity(error)
      },
    )
    this.#identified.set(page, identified)
    page.on('framenavigated', (frame) => this.#identifyFrame(frame, identity))
    // A tab that a page has opened can hold frames by now.
    for (const frame of page.frames()) this.#identifyFrame(frame, identity)
    return identified
  }

  /**
   * A frame of another site has a process of its own, which the session of the page does not reach. Called
   * each time the frame has moved, because it can change its process then. One step at a time for each frame.
   */
  #identifyFrame(frame: Frame, identity: Identity): void {
    if (frame.parentFrame() === null) return
    const before = this.#identifiedFrames.get(frame) ?? Promise.resolve(null)
    const identified = before
      .then((session) => this.#sendToFrame(frame, identity, session))
      .catch((error: unknown) => {
        const isCovered = error instanceof Error && NO_OWN_TARGET.test(error.message)
        if (!isCovered && !frame.isDetached() && !frame.page().isClosed()) this.#warnOfIdentity(error)
        return null
      })
    this.#identifiedFrames.set(frame, identified)
  }

  async #sendToFrame(frame: Frame, identity: Identity, session: CDPSession | null): Promise<CDPSession> {
    if (session) {
      try {
        await session.send('Emulation.setUserAgentOverride', identity)
        return session
      } catch {
        // The frame has left the process of this session.
        session.detach().catch(() => {})
      }
    }
    return this.#sendIdentity(frame, identity)
  }

  /** The browser forgets the identity when the session ends, so it stays open as long as its target. */
  async #sendIdentity(target: Page | Frame, identity: Identity): Promise<CDPSession> {
    const session = await this.context.newCDPSession(target)
    await session.send('Emulation.setUserAgentOverride', identity)
    return session
  }

  #warnOfIdentity(error: unknown): void {
    if (!this.#closing && !this.#gone.signal.aborted) log.warn('a tab did not get the user agent of the window mode', errorFields(error))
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
    // From here on the session does not close a browser without a tab.
    this.#opening++
    try {
      // On Linux the browser ends with its last tab. Asking a dying browser for a tab is a race.
      if (this.context.pages().length === 0) await within(this.#ended, LAST_TAB_GRACE_MS)
      if (this.#closing) throw new Error('the browser is closing')
      const page = await this.context.newPage()
      // Before the first address, so that its request and its first script see it too.
      await this.#identify(page)
      return page
    } finally {
      this.#opening--
      void this.#endWithoutTab()
    }
  }

  /** Whether the session knows of nothing that needs the browser. It does not know of a tab that still loads. */
  get #isIdle(): boolean {
    const hasWork = this.context.pages().length > 0 || this.#opening > 0 || this.#downloading > 0
    return !hasWork && !this.#closing && !this.#gone.signal.aborted
  }

  #watchEnd(page: Page): void {
    page.once('close', () => void this.#endWithoutTab())
  }

  /** Closes a browser that goes on without a tab. Nobody could see it and its profile would count as open. */
  async #endWithoutTab(): Promise<void> {
    if (!this.#isIdle || (await within(this.#ended, LAST_TAB_GRACE_MS))) return
    if (this.#isIdle && !(await this.#hasTarget()) && this.#isIdle) await this.close()
  }

  /**
   * Whether the browser itself has a tab, in any of its windows. The browser library reports a tab
   * only when its first answer is there.
   */
  async #hasTarget(): Promise<boolean> {
    try {
      if (!this.#browser) throw new Error('no connection to the browser')
      const { targetInfos } = await this.#browser.send('Target.getTargets')
      return targetInfos.some(({ type }) => type === 'page')
    } catch (error) {
      if (!this.#closing && !this.#gone.signal.aborted) log.warn('the tabs of the browser were not read', errorFields(error))
      // A browser that stays open can be closed by the user. A tab that is lost does not come back.
      return true
    }
  }

  /** Settles like the work, or rejects when the browser ends first. */
  #unlessGone<T>(work: Promise<T>): Promise<T> {
    return unlessAborted(work, this.#gone.signal)
  }

  async #openAgentTab(): Promise<Page> {
    const page = await this.#newPage()
    // In this order: #adopt sees the new tab too and must not take it for a popup.
    this.#agentPages.add(page)
    await this.#remember(page)
    return page
  }

  async #replaceLastTab(page: Page): Promise<void> {
    if (this.#closing) return
    if (this.context.pages().every((other) => other === page || this.#leaving.has(other))) await this.context.newPage()
    this.#leaving.add(page)
  }

  /**
   * Notes which tab opened which at the moment it happens. Later the browser library can't tell any
   * more: an opener that closes itself at once is already forgotten when the new tab is reported.
   */
  async #watchTargets(): Promise<void> {
    try {
      const protocol = await this.context.browser()?.newBrowserCDPSession()
      if (!protocol) throw new Error('no browser')
      protocol.on('Target.targetCreated', ({ targetInfo: { targetId, openerId } }) => {
        if (openerId === undefined || !this.#agentTargets.has(openerId)) return
        this.#agentTargets.add(targetId)
        const opener = this.#pages.get(openerId)
        if (!opener) return
        this.#openers.set(targetId, opener)
        this.#arriving.set(targetId, opener)
      })
      protocol.on('Target.targetDestroyed', ({ targetId }) => {
        for (const known of [this.#agentTargets, this.#pages, this.#openers, this.#arriving]) known.delete(targetId)
        // It can be a tab that never got its first answer.
        void this.#endWithoutTab()
      })
      await protocol.send('Target.setDiscoverTargets', { discover: true })
      this.#browser = protocol
    } catch (error) {
      log.warn('the browser does not report its new tabs', errorFields(error))
    }
  }

  /** The browser's own id of a tab, or null when the tab is gone. */
  async #targetOf(page: Page): Promise<string | null> {
    try {
      const protocol = await this.context.newCDPSession(page)
      const { targetInfo } = await protocol.send('Target.getTargetInfo')
      await protocol.detach()
      return targetInfo.targetId
    } catch (error) {
      if (!page.isClosed()) log.warn('a tab was not identified', errorFields(error))
      return null
    }
  }

  async #adopt(page: Page): Promise<void> {
    let opener = await page.opener()
    let target: string | null = null
    if (opener) {
      if (!(await this.#isAgents(opener))) return
    } else {
      target = await this.#targetOf(page)
      if (target === null || !this.#agentTargets.has(target) || this.#agentPages.has(page)) return
      opener = this.#openers.get(target) ?? null
    }
    this.#agentPages.add(page)
    this.#onPopup(opener, page)
    // Not waited for: a dialog in the new tab gets its answer after this function.
    void this.#remember(page, target)
  }

  /** Notes the browser's own id of an agent's tab, for the tabs that its pages open. */
  async #remember(page: Page, known: string | null = null): Promise<void> {
    const target = known ?? (await this.#targetOf(page))
    if (target === null) return
    this.#arriving.delete(target)
    if (page.isClosed()) return
    this.#agentTargets.add(target)
    this.#pages.set(target, page)
  }

  async #isAgents(page: Page): Promise<boolean> {
    await this.#adopting.get(page)
    return this.#agentPages.has(page)
  }

  async #answer(dialog: Dialog): Promise<void> {
    const page = dialog.page()
    // In a tab of the user the dialog stays on screen for the user.
    if (!page || !(await this.#isAgents(page))) return
    try {
      // The question whether to leave a page is the one that blocks a navigation when it is dismissed.
      await (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss())
    } catch (error) {
      if (!page.isClosed()) log.warn('a dialog was not answered', errorFields(error))
    }
  }

  async #take(download: Download): Promise<void> {
    // The browser can lose its last tab while a download runs.
    this.#downloading++
    try {
      if (await this.#isAgents(download.page())) await this.#cancel(download)
      else await this.#save(download)
    } finally {
      this.#downloading--
      void this.#endWithoutTab()
    }
  }

  /** Never rejects. */
  async #cancel(download: Download): Promise<void> {
    try {
      await download.cancel()
      // A small file can be complete before it is cancelled. The browser removes the others itself.
      if ((await download.failure()) === null) await download.delete()
    } catch (error) {
      if (!this.#closing) log.warn('a download was not removed', errorFields(error))
    }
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

  /** Never rejects. */
  async #save(download: Download): Promise<void> {
    try {
      // Null means the download finished. Anything else was cancelled or failed in the browser,
      // where the user sees it.
      if ((await download.failure()) !== null) return
      const saving = saveDownload(download, this.#downloadsDir)
      this.#saving.add(saving)
      await saving.finally(() => this.#saving.delete(saving))
    } catch (error) {
      log.warn('a download was not saved', errorFields(error))
    }
  }
}

/** One page is enough for the whole process. Without one now the next that comes is taken. */
function keepSessionsOf(context: BrowserContext): void {
  if (context.pages().some((page) => keepFrameSessions(page))) return
  const keep = (page: Page): void => {
    if (keepFrameSessions(page)) context.off('page', keep)
  }
  context.on('page', keep)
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
  const pid = parseBrowserPid(psOutput, userDataDir, loaded?.executable)
  if (pid === null) log.warn('the browser process was not found', { profileId: basename(userDataDir) })
  return pid
}

/** `executable` is the browser file that the engine starts, if it is known. */
export function parseBrowserPid(psOutput: string, userDataDir: string, executable?: string | null): number | null {
  const flag = '--user-data-dir='
  // Another process can have the flag of the browser in its arguments, such as a search for the browser.
  const isBrowser = executable ? runs(executable) : /^/
  // Helper processes of the browser carry the same folder and a --type.
  const candidates = psOutput
    .split('\n')
    .map((line) => `${line} `)
    .filter((line) => line.includes(flag) && !line.includes(' --type=') && isBrowser.test(commandOf(line)))
  // A child that the browser has just forked shows the browser's command line until it starts its
  // helper. Killing that child would not end the browser.
  const commands = new Map(candidates.map((line) => [Number.parseInt(line, 10), commandOf(line)]))
  const browsers = candidates.filter((line) => commands.get(parentOf(line)) !== commandOf(line))
  // With two matches a guess could end the wrong process.
  const only = (lines: string[]): number | null => (lines.length === 1 ? Number.parseInt(lines[0] ?? '', 10) : null)
  const exact = browsers.filter((line) => line.includes(`${flag}${userDataDir} `))
  if (exact.length > 0) return only(exact)
  // Without a UTF-8 locale ps does not print an ë in the path as it is. The last folder is the
  // profile id and always ASCII. Two matches can only be a copied data folder.
  return only(browsers.filter((line) => line.slice(line.indexOf(flag)).includes(`${sep}${basename(userDataDir)} `)))
}

/**
 * Matches a command that runs this file, also when ps does not print all letters of the path as they are. The
 * system puts the shell before a file that is a script.
 */
function runs(file: string): RegExp {
  const parts = file.split(/[^\x20-\x7e]+/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
  return new RegExp(`^(/\\S+ )?${parts.join('[^/]+')} `)
}

/** The second column of a line of ps. NaN when it is not a number. */
function parentOf(line: string): number {
  return Number.parseInt(line.trimStart().split(/\s+/)[1] ?? '', 10)
}

/** A line of ps without its two process ids. */
function commandOf(line: string): string {
  return line.replace(/^\s*\S+\s+\S+\s+/, '')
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

export function launchFailure(error: unknown): LaunchFailure {
  const message = error instanceof Error ? error.message : ''
  if (/existing browser session|ProcessSingleton|SingletonLock/i.test(message)) return 'profile_in_use'
  if (/no usable sandbox|chromium sandboxing failed/i.test(message)) return 'sandbox'
  // The first is the text that Patchright puts in the place of the second, which is Chromium's own.
  if (/without having a XServer running|Missing X server/i.test(message)) return 'no_display'
  if (/missing dependencies|shared librar/i.test(message)) return 'missing_libraries'
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  return 'unknown'
}
