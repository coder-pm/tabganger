import { execFile, execFileSync } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { basename, join, parse, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserContext, BrowserType, CDPSession, Dialog, Download, Page } from 'patchright'
import { errorFields } from '../errors.ts'
import { unlessAborted } from '../jobs.ts'
import { log } from '../log.ts'
import { within } from '../time.ts'
import type { BrowserDriver, BrowserSession, LaunchFailure, LaunchOptions } from './driver.ts'
import { LaunchError } from './driver.ts'
import { keepFrameObjects } from './frame-objects.ts'
import { keepFrameSessions } from './frame-sessions.ts'
import { readIdentity, registerIdentity, sendReadHints } from './identity.ts'
import { installBrowser } from './install.ts'
import { dropLateObjects } from './late-objects.ts'
import { closeLists, closeOrFree } from './lists.ts'
import { NO_FIRST_WINDOW, QUIET_TAB, startQuietly } from './quiet-start.ts'

const SHOW_LIMIT_MS = 5_000
const SHOW_ONE_TAB_LIMIT_MS = 1_000
const OPEN_TAB_LIMIT_MS = 10_000
const CLOSE_TAB_LIMIT_MS = 5_000
const CLOSE_TAB_LOOK_MS = 500
/**
 * How long the tabs of agents may take to close before their browser. Short, because only the place of the window
 * depends on it and the close of the browser needs the rest of the time.
 */
const CLOSE_FIRST_MS = 1_000
const CLOSE_LIMIT_MS = 10_000
/**
 * How long a browser may take to end after it was asked, before it gets the signal to end. One that is well ends in
 * under 2 seconds, measured up to 1.9 seconds on a slow computer. After that the signal is cleaner than more waiting
 * and a kill: the browser still writes what it has to keep, such as fresh cookies, and leaves out the rest. The price
 * is the history: the pages visited in about the last ten seconds are not written into it. Visits up to 6 seconds
 * before the close were missing and visits from 8 seconds before were there. Cookies and storage are kept.
 */
const CLOSE_ASK_MS = 3_000
/**
 * How long the helper processes of a browser may take to end after its main process, before they are killed. One that
 * is well ends by itself in that time. One of them writes the cookies, so it must not be cut short.
 */
const HELPER_END_MS = 2_000
// On Windows a signal ends a process at once, like a kill.
const HAS_END_SIGNAL = process.platform !== 'win32'
/**
 * How long the making of a new tab waits for news that is on its way: that the tab is gone, or that a browser which
 * refused it or closed it has ended.
 */
const ENDED_MS = 100
// How long a tab may take to answer when the engine asks whether its browser lives. One that is well needs a few ms.
const ANSWER_MS = 150
/**
 * How long a tab that closed without the engine waits for the news that its browser has ended, also a new one that
 * came back closed when no other tab shows that the browser lives. A browser that the user quits closes its tabs
 * first and reports its end later, up to 0.4 seconds later on a Mac and 0.6 seconds later on a computer with a lot
 * to do.
 */
const QUIT_MS = 1_000
// How long the browser may take to end by itself after its last tab was closed, before it is asked for a new one.
const LAST_TAB_GRACE_MS = 500
/**
 * When the session closes a browser that goes on without a tab. A browser does that on macOS and everywhere after a
 * start without its first window. The time counts from the last moment that the browser had work. Longer than QUIT_MS:
 * until then a call can still wait for the news of the end. After a close by the engine a browser that the user quits
 * would count as one closed tab.
 */
const NO_TAB_CLOSE_MS = 1_500
// How long the start may take that only reads what the browser says about itself.
const IDENTITY_LIMIT_MS = 15_000
// The longest file name that macOS and Linux take, in bytes.
const MAX_FILE_NAME = 255
const MAX_EXTENSION = 32

/**
 * What a window asks the user about. The other kinds, such as writing the clipboard, are granted without a
 * question and would stop working.
 */
const ASKED_PERMISSIONS = [
  { name: 'notifications' },
  { name: 'geolocation' },
  { name: 'midi', sysex: true },
  { name: 'clipboard-read' },
  { name: 'window-management' },
  { name: 'local-fonts' },
  { name: 'idle-detection' },
  { name: 'camera' },
  { name: 'microphone' },
]

const PS_ARGUMENTS = ['-axww', '-o', 'pid=,ppid=,args=']
const PS_OPTIONS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5_000 } as const

interface Library {
  browsersDir: string
  chromium: Promise<BrowserType>
  /** The file of the browser, once the library has said it. */
  executable: string | null
}

let loaded: Library | null = null
let hasWarnedOfTabs = false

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
 * `userAgent` is what the browser says in place of its own. `hasHints` means that the library sends the detailed
 * hints that belong to it. Without that its option would make some up. `startsQuietly` means that the library makes
 * the first tab of a browser that starts without its first window. Without that the start would wait for one.
 */
export function launchSettings(
  options: LaunchOptions,
  downloadsPath: string,
  userAgent?: string,
  hasHints = false,
  startsQuietly = false,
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
      ...(userAgent !== undefined && hasHints ? { userAgent } : {}),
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
        // On macOS the first window would take the keyboard from what the user is doing.
        ...(!headless && startsQuietly ? [NO_FIRST_WINDOW] : []),
        // Only this switch reaches a shared worker.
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
  /** How long the start may take that only reads the identity. For tests. */
  identityLimitMs?: number
  /** Puts the detailed hints into the messages of the library. For tests. */
  sendReadHints?: (page: Page) => boolean
  /** Lets the library make the first tab of a browser that starts without its first window. For tests. */
  startQuietly?: (chromium: BrowserType) => boolean
}

/** What the browser would say with a window. */
interface WindowUserAgent {
  userAgent: string
  /** Whether the library sends the detailed hints that belong to it. */
  hasHints: boolean
}

export class PatchrightDriver implements BrowserDriver {
  readonly #browsersDir: string
  readonly #tmpDir: string
  readonly #downloadHost: string | undefined
  readonly #identityLimitMs: number
  readonly #sendReadHints: (page: Page) => boolean
  readonly #startQuietly: (chromium: BrowserType) => boolean
  /** Never rejects. Null until a start without a window needs it. */
  #identity: Promise<WindowUserAgent | null> | null = null
  /** The folder of the browser that only reads the identity, while it runs. */
  #readingFolder: string | null = null

  constructor(options: DriverOptions) {
    this.#browsersDir = options.browsersDir
    this.#tmpDir = options.tmpDir
    this.#downloadHost = options.downloadHost
    this.#identityLimitMs = options.identityLimitMs ?? IDENTITY_LIMIT_MS
    this.#sendReadHints = options.sendReadHints ?? sendReadHints
    this.#startQuietly = options.startQuietly ?? startQuietly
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
    const startsQuietly = !options.headless && this.#startQuietly(chromium)
    const { userDataDir, settings } = launchSettings(options, downloadsPath, identity?.userAgent, identity?.hasHints, startsQuietly)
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
    killBrowserOf(userDataDir)
    // This start can still wait for the reading, whose browser has another folder. All profiles share it, so
    // another one that starts in the same moment then goes on without the identity and with the warning.
    if (this.#readingFolder !== null) killBrowserOf(this.#readingFolder)
  }

  /** Read once for all profiles. After a failure the next start tries again. */
  #windowIdentity(chromium: BrowserType, options: LaunchOptions): Promise<WindowUserAgent | null> {
    this.#identity ??= this.#readIdentity(chromium, options).catch((error: unknown) => {
      log.warn('the user agent of a browser with a window was not read, pages see HeadlessChrome', errorFields(error))
      this.#identity = null
      return null
    })
    return this.#identity
  }

  /** Starts the browser for a moment with a folder of its own. */
  async #readIdentity(chromium: BrowserType, options: LaunchOptions): Promise<WindowUserAgent> {
    const folder = await mkdtemp(join(this.#tmpDir, 'identity-'))
    // The folder is thrown away, so the keychain of the system stays out of it.
    const { settings } = launchSettings({ ...options, userDataDir: folder, keychain: 'mock' }, folder)
    const reading = (async () => {
      const context = await chromium.launchPersistentContext(folder, { ...settings, timeout: this.#identityLimitMs })
      try {
        keepSessionsOf(context)
        const identity = await readIdentity(context, folder)
        const [page] = context.pages()
        if (!identity || !page) throw new Error('the browser did not say everything')
        registerIdentity(identity)
        return { userAgent: identity.userAgent, hasHints: this.#sendReadHints(page) }
      } finally {
        await context.close()
      }
    })()
    this.#readingFolder = folder
    try {
      if (!(await within(reading, this.#identityLimitMs))) {
        // Its end lets the reading fail, which closes what is left.
        killBrowserOf(folder)
        await within(reading.catch(() => {}), CLOSE_LIMIT_MS)
        throw new Error('the browser does not answer')
      }
      return await reading
    } finally {
      this.#readingFolder = null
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
  /** Settles when the browser has reported its end. Its process can still be there. */
  readonly #over: Promise<void>
  /** Settles when the browser process is gone. Its temporary files can still be there. */
  readonly #exited: Promise<void>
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
  /** The context has reported its end. The process can still be there for a moment. */
  #isOver = false
  /** How many new tabs were asked for and have not come yet. */
  #opening = 0
  /** How many downloads run or are being saved. */
  #downloading = 0
  /** Goes up whenever the browser gets something to do: a tab, a wish for a new one or a download. */
  #workCount = 0
  /** Speaks with the browser itself. Null when it does not answer that way. */
  #browser: CDPSession | null = null

  private constructor(
    context: BrowserContext,
    ended: Promise<void>,
    pid: number | null,
    options: LaunchOptions,
    downloadsPath: string,
  ) {
    this.context = context
    this.pid = pid
    this.hasWindow = !options.headless
    this.#userDataDir = options.userDataDir
    this.#downloadsDir = options.downloadsDir
    // The context reports its end a moment before the process is gone. A new browser on the same
    // folder must wait for the process.
    this.#over = ended.then(() => {
      this.#isOver = true
    })
    this.#exited = this.#over.then(async () => {
      await waitForExit(pid)
      this.#gone.abort(new Error('the browser has ended'))
    })
    this.#ended = this.#exited.then(() => removeFolder(downloadsPath))
  }

  static async start(context: BrowserContext, options: LaunchOptions, downloadsPath: string): Promise<PatchrightSession> {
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
    const session = new PatchrightSession(context, ended, pid, options, downloadsPath)
    await Promise.race([session.#watchTargets().then(() => session.#leavePermissionsOpen()), ended])
    context.off('download', early)
    context.on('download', (download) => void session.#take(download))
    for (const download of downloads) void session.#take(download)
    context.on('dialog', (dialog) => void session.#answer(dialog))
    context.off('dialog', quiet)
    for (const page of context.pages()) session.#watchEnd(page)
    // The only tab can be gone already.
    void session.#endWithoutTab()
    context.on('page', (page) => {
      session.#watchEnd(page)
      session.#adopting.set(
        page,
        session.#adopt(page).catch((error: unknown) => log.warn('a new tab was not looked at', errorFields(error))),
      )
    })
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
    try {
      await replaced
    } catch (error) {
      // The tab goes with the browser then.
      if (!this.#closing && !this.#isOver) throw error
    }
    if (this.#closing || this.#isOver) return
    if (!(await this.#closePages([page], CLOSE_TAB_LIMIT_MS))) throw new Error('the tab does not close')
  }

  /** Returns whether all of them closed within the limit. */
  #closePages(pages: Page[], limitMs: number): Promise<boolean> {
    // On macOS the list of a select is a menu of the system. While one is open in any tab, the browser
    // closes no tab.
    const free = async (): Promise<void> => {
      const lists = await closeLists(this.context)
      if (lists > 0) log.debug('open lists were taken away, so that a tab can close', { lists })
    }
    return closeOrFree(() => Promise.all(pages.map((page) => page.close())), free, { lookMs: CLOSE_TAB_LOOK_MS, limitMs })
  }

  onPopup(listener: (opener: Page | null, popup: Page) => void): void {
    this.#onPopup = listener
  }

  isOpening(page: Page): boolean {
    return [...this.#arriving.values()].includes(page)
  }

  get isClosing(): boolean {
    return this.#closing !== null
  }

  async endedByItself(): Promise<boolean> {
    if (this.#closing !== null) return false
    if (this.#isOver) return true
    if (!this.#browser) return false
    let isRefused = false
    // A browser that the user quits closes its tabs first and still answers for a moment. So an answer does not say
    // that it lives. Only a refusal or the news of its end ends the wait.
    const refusal = new Promise<void>((resolve) => {
      this.#browser?.send('Browser.getVersion').catch(() => {
        isRefused = true
        resolve()
      })
    })
    await within(Promise.race([refusal, this.#over]), QUIT_MS)
    return !this.isClosing && (this.#isOver || isRefused)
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

  async #showAnyTab(): Promise<void> {
    // The user's own tabs first: each tab of an agent is alone in its window and would hide them.
    const pages = this.context.pages().reverse()
    const ofUser = pages.filter((page) => !this.#agentPages.has(page))
    const ofAgents = pages.filter((page) => this.#agentPages.has(page))
    // One crashed tab says nothing about the browser.
    for (const page of [...ofUser, ...ofAgents]) {
      try {
        if (await within(page.bringToFront(), SHOW_ONE_TAB_LIMIT_MS)) return
      } catch {
        // The next tab may work.
      }
    }
    // It comes up behind everything else.
    const page = await this.#newPage()
    await within(page.bringToFront(), SHOW_ONE_TAB_LIMIT_MS)
  }

  async #newPage(): Promise<Page> {
    // From here on the session does not close a browser without a tab.
    this.#opening++
    this.#workCount++
    try {
      // On Linux the browser can end with its last tab. Asking a dying browser for a tab is a race.
      if (this.context.pages().length === 0) await within(this.#ended, LAST_TAB_GRACE_MS)
      if (this.#closing) throw new Error('the browser is closing')
      return await this.#makePage()
    } finally {
      this.#opening--
      void this.#endWithoutTab()
    }
  }

  /**
   * Makes a tab that does not take the keyboard from what the user is doing. It gets a window of its own: a tab
   * behind another one in its window is not drawn, so a page would not load what comes on scroll.
   */
  async #makePage(): Promise<Page> {
    if (!this.hasWindow) return this.context.newPage()
    const browser = this.#browser
    const before = this.context.pages()
    const { promise: made, resolve: name } = Promise.withResolvers<string>()
    const { promise: gone, resolve: lose } = Promise.withResolvers<void>()
    const refused = new AbortController()
    // The news that a tab is gone can be here before the answer that has its id.
    const destroyed = new Set<string>()
    let id: string | null = null
    const note = ({ targetId }: { targetId: string }): void => {
      destroyed.add(targetId)
      if (targetId === id) lose()
    }
    browser?.on('Target.targetDestroyed', note)
    // Known by its id: a page can open a tab of its own at the same moment.
    const coming = this.context.waitForEvent('page', {
      predicate: async (page) => {
        const target = await this.#targetOf(page)
        const wanted = await made
        // A tab that is closed before its id is read has none any more. The caller then gets the closed page.
        return target === wanted || (target === null && (await within(gone, ENDED_MS)) && page.isClosed())
      },
      signal: refused.signal,
      // No limit: the caller has its own. After a limit here nobody would know of a tab that comes later. When an
      // agent opens a tab, the caller closes one that comes after its limit. The tab that replaces the last one
      // stays when it comes late: it is empty and belongs to no agent, as a replacement does. The wait ends with
      // the browser at the latest.
      timeout: 0,
    })
    // Its end is not waited for after a refusal.
    coming.catch(() => {})
    try {
      if (!browser) throw new Error('no connection to the browser')
      id = (await browser.send('Target.createTarget', QUIET_TAB)).targetId
      if (destroyed.has(id)) lose()
      name(id)
    } catch (error) {
      refused.abort()
      browser?.off('Target.targetDestroyed', note)
      // A browser that ends refuses too, some time before it reports its end.
      if ((await within(this.#over, ENDED_MS)) || this.isClosing) throw error
      let page: Page
      try {
        page = await this.context.newPage()
      } catch {
        // The browser is on its way out after all. What it said first is what the caller gets.
        throw error
      }
      if (!hasWarnedOfTabs) log.warn('a new tab was not made in the background, it comes to the front', errorFields(error))
      hasWarnedOfTabs = true
      return page
    }
    const page = await coming.finally(() => browser.off('Target.targetDestroyed', note))
    if (!page.isClosed()) return page
    // A browser that ends closes its tabs too. After an error the caller starts another one. Every other call that
    // opens a tab in the profile waits for this one, so the whole time is only for a browser that may be ending.
    const closed = performance.now()
    await within(this.#over, ENDED_MS)
    if (!this.#isOver && !(await this.#isAlive(before))) await within(this.#over, QUIT_MS - (performance.now() - closed))
    if (this.#isOver || this.isClosing) throw new Error('the browser has ended')
    return page
  }

  /**
   * Whether the tabs that are left show that the browser lives. An open tab alone does not prove it: a quit closes the
   * tabs one after another and one whose page stands still stays for half a second. So the browser counts as alive when
   * none of the tabs from `before` has closed and one that is left answers. The process of the page has to give this
   * answer. No script runs for it and the page can not notice it.
   */
  async #isAlive(before: Page[]): Promise<boolean> {
    const hasLost = (): boolean => before.some((page) => page.isClosed())
    const ask = async (page: Page): Promise<void> => {
      const protocol = await this.context.newCDPSession(page)
      await protocol.send('Page.getFrameTree')
      protocol.detach().catch(() => {})
    }
    if (hasLost()) return false
    // Without a tab, or when all of them refuse, this rejects.
    const answer = Promise.any(this.context.pages().map(ask))
    return (await within(answer, ANSWER_MS).catch(() => false)) && !hasLost()
  }

  /** Whether the session knows of nothing that needs the browser. It does not know of a tab that still loads. */
  get #isIdle(): boolean {
    const hasWork = this.context.pages().length > 0 || this.#opening > 0 || this.#downloading > 0
    return !hasWork && !this.#closing && !this.#gone.signal.aborted
  }

  #watchEnd(page: Page): void {
    this.#workCount++
    page.once('close', () => void this.#endWithoutTab())
  }

  /**
   * Closes a browser that goes on without a tab. Nobody could see it and its profile would count as open. Work that
   * came during the wait ends this wait for good. When that work is over, a new one starts.
   */
  async #endWithoutTab(): Promise<void> {
    const before = this.#workCount
    const isStillIdle = (): boolean => this.#isIdle && this.#workCount === before
    if (!this.#isIdle || (await within(this.#ended, NO_TAB_CLOSE_MS))) return
    if (isStillIdle() && !(await this.#hasTarget()) && isStillIdle()) await this.close()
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
    if (this.context.pages().every((other) => other === page || this.#leaving.has(other))) await this.#makePage()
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
      protocol.on('Target.targetCreated', ({ targetInfo: { targetId, type, openerId } }) => {
        if (openerId === undefined || !this.#agentTargets.has(openerId)) {
          if (type === 'page') log.debug('a new tab was not opened by a tab of an agent', { tab: targetId, opener: openerId ?? null })
          return
        }
        this.#agentTargets.add(targetId)
        const opener = this.#pages.get(openerId)
        if (!opener) return log.debug('a tab of an agent opened a new one before the engine had its page', { tab: targetId, opener: openerId })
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

  /**
   * Without a window the browser answers a page that asks for a permission with a no and stores it in the profile,
   * where it also counts for a window. With this setting the request ends and nothing is stored. The browser drops
   * the setting with the session that made it, so it goes over the one that stays.
   */
  async #leavePermissionsOpen(): Promise<void> {
    if (this.hasWindow) return
    try {
      const browser = this.#browser
      if (!browser) throw new Error('no connection to the browser')
      await Promise.all(ASKED_PERMISSIONS.map((permission) => browser.send('Browser.setPermission', { permission, setting: 'prompt' })))
    } catch (error) {
      log.warn('a page that asks for a permission can leave a no in the profile', errorFields(error))
    }
  }

  /** The browser's own id of a tab, or null when the tab is gone. */
  async #targetOf(page: Page): Promise<string | null> {
    try {
      const protocol = await this.context.newCDPSession(page)
      const { targetInfo } = await protocol.send('Target.getTargetInfo')
      // Not waited for: while the tab shows a dialog this does not end, and the dialog waits for what comes of the id.
      protocol.detach().catch(() => {})
      return targetInfo.targetId
    } catch (error) {
      if (page.isClosed()) log.debug('a new tab was closed before it was identified')
      else log.warn('a tab was not identified', errorFields(error))
      return null
    }
  }

  async #adopt(page: Page): Promise<void> {
    let opener = await page.opener()
    let target: string | null = null
    if (opener) {
      if (!(await this.#isAgents(opener))) return log.debug('a new tab is left to the user, because its opener is no tab of an agent')
    } else {
      target = await this.#targetOf(page)
      if (target === null || this.#agentPages.has(page)) return
      if (!this.#agentTargets.has(target)) return log.debug('a new tab is left to the user, because no tab of an agent is known to have opened it', { tab: target })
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
    if (page.isClosed()) return log.debug('a tab of an agent was closed before the engine had noted its id', { tab: target })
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
    this.#workCount++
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
    // The browser gives the next start the place of the window that closes last. That is to be the user's.
    if (this.hasWindow) {
      const ofAgents = this.context.pages().filter((page) => this.#agentPages.has(page))
      try {
        if (!(await this.#closePages(ofAgents, CLOSE_FIRST_MS))) log.debug('the tabs of agents did not close before the browser')
      } catch (error) {
        log.debug('the tabs of agents were not closed before the browser', errorFields(error))
      }
    }
    // Patchright deletes its copy of a download when the browser closes.
    await within(Promise.allSettled(this.#saving), 1_000)
    // Exactly one close per browser: a second one makes Patchright kill Chromium.
    const closed = this.context.close().catch((error: unknown) => {
      log.warn('closing the browser failed', errorFields(error))
    })
    // The library settles its close after it has removed its own temporary files, so an ordinary close waits for both.
    let hasEnded = await within(Promise.all([closed, this.#exited]), HAS_END_SIGNAL ? CLOSE_ASK_MS : CLOSE_LIMIT_MS)
    if (!hasEnded && HAS_END_SIGNAL) {
      const helpers = this.#findHelpers()
      this.#signalEnd()
      // Only the process counts from here on. The close of the library may never settle.
      hasEnded = await within(this.#exited, CLOSE_LIMIT_MS - CLOSE_ASK_MS)
      // The list is complete before the profile can be opened again. The kill below ends the helpers too.
      if (hasEnded) void endHelpers(await helpers, this.#userDataDir)
    }
    if (!hasEnded) {
      log.warn('the browser did not close in time and is killed', { pid: this.pid })
      this.kill()
    }
    await this.#ended
  }

  /** The helper processes of this browser. Never rejects. */
  async #findHelpers(): Promise<number[]> {
    const output = await readProcesses()
    if (output === null) return []
    // A browser without a tab is closed outside the queue of its profile, which can have a new browser by now. The
    // helpers of the two look the same, so none is taken.
    const browser = parseBrowserPid(output, this.#userDataDir, loaded?.executable)
    if (browser !== null && browser !== this.pid) return []
    return parseHelperPids(output, this.#userDataDir)
  }

  /**
   * Lets the browser end in its own short way. Only its main process gets the signal and tells the others to end. One
   * that does not, for example because it stands still, is left and `endHelpers` kills it a moment later.
   */
  #signalEnd(): void {
    // The process id may belong to another program by now.
    if (this.pid === null || this.#gone.signal.aborted) return
    log.warn('the browser did not end when it was asked and gets the signal to end', { pid: this.pid })
    try {
      process.kill(this.pid, 'SIGTERM')
    } catch {
      // The process has just ended.
    }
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
  const isKept = (page: Page): boolean => [keepFrameSessions(page), keepFrameObjects(page), dropLateObjects(page)].every(Boolean)
  if (context.pages().some(isKept)) return
  const keep = (page: Page): void => {
    if (isKept(page)) context.off('page', keep)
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
  const output = await readProcesses()
  return output === null ? null : foundPid(output, userDataDir)
}

/** What ps prints. Null when it can not be read. */
async function readProcesses(): Promise<string | null> {
  try {
    return (await promisify(execFile)('ps', PS_ARGUMENTS, PS_OPTIONS)).stdout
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

const FOLDER_FLAG = '--user-data-dir='

/** `executable` is the browser file that the engine starts, if it is known. */
export function parseBrowserPid(psOutput: string, userDataDir: string, executable?: string | null): number | null {
  // Another process can have the flag of the browser in its arguments, such as a search for the browser.
  const isBrowser = executable ? runs(executable) : /^/
  // Helper processes of the browser carry the same folder and a --type.
  const candidates = psOutput
    .split('\n')
    .map((line) => `${line} `)
    .filter((line) => line.includes(FOLDER_FLAG) && !line.includes(' --type=') && isBrowser.test(commandOf(line)))
  // A child that the browser has just forked shows the browser's command line until it starts its
  // helper. Killing that child would not end the browser.
  const commands = new Map(candidates.map((line) => [Number.parseInt(line, 10), commandOf(line)]))
  const browsers = candidates.filter((line) => commands.get(parentOf(line)) !== commandOf(line))
  // With two matches a guess could end the wrong process.
  const [browser = '', ...more] = linesOfFolder(browsers, userDataDir)
  return browser === '' || more.length > 0 ? null : Number.parseInt(browser, 10)
}

/** The helper processes of the browser with this folder, whatever file they run from. */
export function parseHelperPids(psOutput: string, userDataDir: string): number[] {
  const helpers = psOutput
    .split('\n')
    .map((line) => `${line} `)
    .filter((line) => line.includes(FOLDER_FLAG) && line.includes(' --type='))
  const found = linesOfFolder(helpers, userDataDir)
  // Two paths can only be a copied data folder. Which one is meant can't be told.
  const paths = new Set(found.map((line) => line.slice(line.indexOf(FOLDER_FLAG)).split(`${sep}${basename(userDataDir)} `)[0]))
  return paths.size > 1 ? [] : found.map((line) => Number.parseInt(line, 10))
}

function linesOfFolder(lines: string[], userDataDir: string): string[] {
  const exact = lines.filter((line) => line.includes(`${FOLDER_FLAG}${userDataDir} `))
  if (exact.length > 0) return exact
  // Without a UTF-8 locale ps does not print an ë in the path as it is. The last folder is the
  // profile id and always ASCII. Two matches can only be a copied data folder.
  return lines.filter((line) => line.slice(line.indexOf(FOLDER_FLAG)).includes(`${sep}${basename(userDataDir)} `))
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

function killBrowserOf(userDataDir: string): void {
  const pid = findBrowserPidNow(userDataDir)
  if (pid !== null) killBrowser(pid)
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

/**
 * Kills those of the helper processes that are still there a moment after their browser. One by one and only these: a
 * new browser can run in the same folder by then. Never rejects.
 */
async function endHelpers(helpers: number[], userDataDir: string): Promise<void> {
  if (helpers.length === 0) return
  await sleep(HELPER_END_MS, undefined, { ref: false })
  const output = await readProcesses()
  if (output === null) return
  const running = new Set(parseHelperPids(output, userDataDir))
  let count = 0
  for (const pid of helpers.filter((helper) => running.has(helper))) {
    try {
      process.kill(pid, 'SIGKILL')
      count++
    } catch {
      // The process has just ended.
    }
  }
  if (count > 0) log.warn('processes of a browser that were left after its end are ended', { count })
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
