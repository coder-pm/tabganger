import { execFile, execFileSync } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { basename, join, parse, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserContext, BrowserType, CDPSession, Dialog, Download, Page } from 'patchright'
import { errorFields } from '../errors.ts'
import { unlessAborted } from '../jobs.ts'
import { log } from '../log.ts'
import type { BrowserKind } from '../profiles.ts'
import { within } from '../time.ts'
import type { BrowserDriver, BrowserSession, LaunchFailure, LaunchOptions } from './driver.ts'
import { LaunchError } from './driver.ts'
import { keepFrameObjects } from './frame-objects.ts'
import { keepFrameSessions } from './frame-sessions.ts'
import type { Identity } from './identity.ts'
import { bindIdentity, readIdentity, registerIdentity, sendReadHints, sendUserAgentAgain } from './identity.ts'
import { installBrowser } from './install.ts'
import { dropLateObjects } from './late-objects.ts'
import { closeLists, closeOrFree } from './lists.ts'
import { NO_FIRST_WINDOW, QUIET_TAB, startQuietly } from './quiet-start.ts'
import { noticeReplacedDocuments } from './replaced-documents.ts'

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
 * and a kill: the browser writes its settings and the state of its windows and marks the profile as ended in order, so
 * the next start restores nothing and asks nothing. It does not write its cookies at that moment. What it had written
 * before is kept. It writes its cookies about half a minute after the first one that is not written yet, and every
 * later one with it. A cookie that is not written yet is kept most of the time and can be lost: measured in 8 of 640
 * such ends with a cookie of the last seconds on some computers with Linux and in none on others. A browser that stands
 * still and has to be killed loses the cookies that it had not written when it stopped working. The history can miss
 * the visits of the last seconds, up to about ten.
 *
 * The browser acts on one signal only, so there is no second, harder one before the kill. Its other signal asks for an
 * ordinary exit, which a page that asks before it is left holds up for good.
 */
const CLOSE_ASK_MS = 3_000
/**
 * How long the helper processes of a browser may take to end after its main process, before they are killed. One that
 * is well ends by itself within some 30 ms, measured 26 ms at most in 160 closes. 2 seconds are a wide margin.
 */
const HELPER_END_MS = 2_000
// On Windows a signal ends a process at once, like a kill.
const HAS_END_SIGNAL = process.platform !== 'win32'
/**
 * How long the making of a new tab waits for news that is on its way: that the tab is gone, or that a browser which
 * refused it has ended.
 */
const ENDED_MS = 100
/**
 * How long a tab that closed without the engine waits for the news that its browser has ended, also a new one that
 * came back closed. A browser that the user quits closes its tabs first and reports its end later, up to 0.4 seconds
 * later on a Mac and 0.6 seconds later on a computer with a lot to do.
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
/**
 * How long Google Chrome may take to answer at its start. When a policy forbids remote debugging, it opens its window
 * and never answers. The library alone would then wait for 180 seconds.
 */
const CHROME_START_LIMIT_MS = 20_000
// The longest file name that macOS and Linux take, in bytes.
const MAX_FILE_NAME = 255
const MAX_EXTENSION = 32
/**
 * The folder in the folder of a profile that gets the crash reports of its browser. Without the argument that names it
 * they go beside the data of a browser in the home folder of the user, for Google Chrome into the folder of the user's
 * own Chrome. The dump of a page that crashed would stay there when its profile is deleted.
 */
const CRASH_FOLDER = 'Crashpad'
/**
 * Where the browser asks what the fields of a page are for. Without the argument that names it the browser would send
 * numbers that stand for the fields of every page with a form to its maker, and a report after some forms are sent.
 * The browser refuses to connect to port 9 by itself, so neither leaves it, also when a program listens there. Another
 * port would not do. The price: the browser offers a stored address only where it knows the fields by itself. A form
 * that it understood only with the answer, such as one with two address fields or with fields that have no labels, is
 * no longer offered one.
 */
const AUTOFILL_SERVER = 'http://127.0.0.1:9/'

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
/** The same with the process group in the place of the parent. */
const PS_GROUP_ARGUMENTS = ['-axww', '-o', 'pid=,pgid=,args=']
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
 * `executablePath` is the file of Google Chrome, for a profile that runs in it. Without that the library starts its own
 * browser. `autofillServer` is the address that the browser asks what the fields of a page are for.
 */
export function launchSettings(
  options: LaunchOptions,
  downloadsPath: string,
  userAgent?: string,
  hasHints = false,
  startsQuietly = false,
  executablePath?: string,
  autofillServer = AUTOFILL_SERVER,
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
      ...(executablePath === undefined ? {} : { executablePath }),
      // Without it Patchright starts the headless shell, another browser that is not installed.
      ...(headless && executablePath === undefined ? { channel: 'chromium' } : {}),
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
        `--breakpad-dump-location=${join(options.userDataDir, CRASH_FOLDER)}`,
        `--autofill-server-url=${autofillServer}`,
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

/** Where the installer of Google Chrome puts it. Null on a system where the engine does not look for it. */
export function chromePath(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  return platform === 'linux' ? '/opt/google/chrome/chrome' : null
}

interface DriverOptions {
  browsersDir: string
  tmpDir: string
  /** Another server to download the browser from. For tests. */
  downloadHost?: string
  /** How long the start may take that only reads the identity. For tests. */
  identityLimitMs?: number
  /** The file of Google Chrome, in place of the usual one. For tests. */
  chromePath?: string
  /** The address that the browser asks what the fields of a page are for. For tests. */
  autofillServer?: string
  /** How long Google Chrome may take to answer at its start. For tests. */
  chromeStartLimitMs?: number
  /** Puts the detailed hints into the messages of the library. For tests. */
  sendReadHints?: (page: Page) => boolean
  /** Lets the library make the first tab of a browser that starts without its first window. For tests. */
  startQuietly?: (chromium: BrowserType) => boolean
}

/** What the browser would say with a window. */
interface WindowIdentity {
  identity: Identity
  /** Whether the library sends the detailed hints that belong to it. */
  hasHints: boolean
}

/** The file of Google Chrome as it was found at a start. */
interface ChromeFile {
  path: string
  /** Another one means another file. An update that leaves all six numbers in it as they were is not seen. */
  mark: string
}

interface KnownIdentity {
  /** The mark of the file that was asked. The own browser has none, because it is one fixed build. */
  mark: string | undefined
  reading: Promise<WindowIdentity | null>
}

export class PatchrightDriver implements BrowserDriver {
  readonly #browsersDir: string
  readonly #tmpDir: string
  readonly #downloadHost: string | undefined
  readonly #identityLimitMs: number
  readonly #chromePath: string | null
  readonly #autofillServer: string
  readonly #chromeStartLimitMs: number
  readonly #sendReadHints: (page: Page) => boolean
  readonly #startQuietly: (chromium: BrowserType) => boolean
  /** By the kind of browser. There is none until a start without a window needs it. */
  readonly #identities = new Map<BrowserKind, KnownIdentity>()
  /** The folders of the browsers that only read the identity, while they run, with the kind of each. */
  readonly #readingFolders = new Map<string, BrowserKind>()
  /** The folders of the starts that were ended. One that has not started its browser yet starts none. */
  readonly #endedStarts = new Set<string>()

  constructor(options: DriverOptions) {
    this.#browsersDir = options.browsersDir
    this.#tmpDir = options.tmpDir
    this.#downloadHost = options.downloadHost
    this.#identityLimitMs = options.identityLimitMs ?? IDENTITY_LIMIT_MS
    this.#chromePath = options.chromePath ?? chromePath()
    this.#autofillServer = options.autofillServer ?? AUTOFILL_SERVER
    this.#chromeStartLimitMs = options.chromeStartLimitMs ?? CHROME_START_LIMIT_MS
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
    this.#endedStarts.delete(options.userDataDir)
    let chrome = options.browser === 'chrome' ? await this.#findChrome() : undefined
    const chromium = await loadChromium(this.#browsersDir)
    await mkdir(this.#tmpDir, { recursive: true, mode: 0o700 })
    let known = options.headless ? await this.#windowIdentity(chromium, options, chrome) : null
    if (options.headless && chrome !== undefined) {
      // Chrome can have updated itself during the reading. The answer then belongs to a file that does not start here.
      const now = await this.#findChrome()
      if (now.mark !== chrome.mark && !this.#endedStarts.has(options.userDataDir)) {
        chrome = now
        // Once only, so that the start comes to an end. A file that changes again during this reading starts with what
        // this reading said.
        known = await this.#windowIdentity(chromium, options, chrome)
      }
    }
    const { identity, hasHints } = known ?? {}
    // The reading can have been ended in the place of this start, which had no browser yet.
    if (this.#endedStarts.has(options.userDataDir)) throw new LaunchError('stopped')
    const downloadsPath = await mkdtemp(join(this.#tmpDir, 'downloads-'))
    const startsQuietly = !options.headless && this.#startQuietly(chromium)
    const { userDataDir, settings } = launchSettings(options, downloadsPath, identity?.userAgent, hasHints, startsQuietly, chrome?.path, this.#autofillServer)
    let context: BrowserContext
    try {
      context = await (chrome === undefined
        ? chromium.launchPersistentContext(userDataDir, settings)
        : this.#startChrome(chromium, userDataDir, settings, chrome.path))
    } catch (error) {
      await removeFolder(downloadsPath)
      throw error instanceof LaunchError ? error : new LaunchError(launchFailure(error))
    }
    const [page] = context.pages()
    const isBound = identity !== undefined && hasHints === true && page !== undefined && bindIdentity(page, identity)
    const session = await PatchrightSession.start(context, options, downloadsPath, this.#fileOf(options.browser))
    // The pages of the start got theirs before the browser was known. It can have been that of the other kind.
    if (isBound) await Promise.all(context.pages().map((one) => sendUserAgentAgain(one, identity.userAgent)))
    return session
  }

  kill(userDataDir: string, browser: BrowserKind): void {
    this.#endedStarts.add(userDataDir)
    killBrowserOf(userDataDir, this.#fileOf(browser))
    // This start can still wait for the reading, whose browser has another folder. All profiles of the kind share it,
    // so another one that starts in the same moment then goes on without the identity and with the warning.
    for (const [folder, kind] of this.#readingFolders) {
      if (kind === browser) killBrowserOf(folder, this.#fileOf(browser))
    }
  }

  /** The file that runs in the folder of such a profile, if it is known. */
  #fileOf(browser: BrowserKind): string | null {
    return browser === 'chrome' ? this.#chromePath : (loaded?.executable ?? null)
  }

  async #findChrome(): Promise<ChromeFile> {
    try {
      const path = this.#chromePath
      if (path === null) throw new Error('no usual place')
      await access(path, constants.X_OK)
      // The path can be a link, which an update can point to another file.
      const [own, target] = await Promise.all([lstat(path), stat(path)])
      // A folder passes the check above.
      if (!target.isFile()) throw new Error('not a file')
      return { path, mark: [own, target].map(({ ino, size, mtimeMs }) => `${ino} ${size} ${mtimeMs}`).join(' ') }
    } catch {
      throw new LaunchError('chrome_missing')
    }
  }

  /** Ends a Chrome that does not answer in time. */
  async #startChrome(chromium: BrowserType, userDataDir: string, settings: ContextOptions, file: string): Promise<BrowserContext> {
    const starting = chromium.launchPersistentContext(userDataDir, { ...settings, timeout: this.#chromeStartLimitMs })
    try {
      if (await within(starting, this.#chromeStartLimitMs)) return await starting
    } catch (error) {
      if (launchFailure(error) !== 'timeout') throw error
    }
    // Also after a timeout of the library, which only asks the browser to close and does not wait for its end.
    killBrowserOf(userDataDir, file)
    // An answer that comes after all is of no use any more.
    starting.then((context) => context.close()).catch(() => {})
    await within(starting.catch(() => {}), CLOSE_LIMIT_MS)
    throw new LaunchError('chrome_no_answer')
  }

  /**
   * Read once for all profiles of the kind and again when the file of Google Chrome has changed, because Chrome updates
   * itself. After a failure the next start tries again. Rejects only when Google Chrome did not answer in time. Another
   * start of it would take too long for the call that waits.
   */
  #windowIdentity(chromium: BrowserType, options: LaunchOptions, chrome?: ChromeFile): Promise<WindowIdentity | null> {
    const { browser } = options
    const known = this.#identities.get(browser)
    if (known && known.mark === chrome?.mark) return known.reading
    const next: KnownIdentity = {
      mark: chrome?.mark,
      reading: this.#readIdentity(chromium, options, chrome?.path).catch((error: unknown) => {
        // A start that found another file can have put its own reading there meanwhile.
        if (this.#identities.get(browser) === next) this.#identities.delete(browser)
        if (error instanceof LaunchError) throw error
        log.warn('the user agent of a browser with a window was not read, pages see HeadlessChrome', errorFields(error))
        return null
      }),
    }
    this.#identities.set(browser, next)
    return next.reading
  }

  /** Starts the browser for a moment with a folder of its own. */
  async #readIdentity(chromium: BrowserType, options: LaunchOptions, chrome?: string): Promise<WindowIdentity> {
    const { browser } = options
    const folder = await mkdtemp(join(this.#tmpDir, 'identity-'))
    // The folder is thrown away, so the keychain of the system stays out of it.
    const { settings } = launchSettings({ ...options, userDataDir: folder, keychain: 'mock' }, folder, undefined, false, false, chrome, this.#autofillServer)
    const reading = (async () => {
      const context = await chromium.launchPersistentContext(folder, { ...settings, timeout: this.#identityLimitMs })
      try {
        keepSessionsOf(context)
        const identity = await readIdentity(context, folder)
        const [page] = context.pages()
        if (!identity || !page) throw new Error('the browser did not say everything')
        registerIdentity(identity)
        return { identity, hasHints: this.#sendReadHints(page) }
      } finally {
        await context.close()
      }
    })()
    this.#readingFolders.set(folder, browser)
    try {
      const isInTime = await within(reading, this.#identityLimitMs).catch((error: unknown) => {
        if (chrome === undefined || launchFailure(error) !== 'timeout') throw error
        return false
      })
      if (!isInTime) {
        // Its end lets the reading fail, which closes what is left.
        killBrowserOf(folder, this.#fileOf(browser))
        await within(reading.catch(() => {}), CLOSE_LIMIT_MS)
        throw chrome === undefined ? browserSilent() : new LaunchError('chrome_no_answer')
      }
      return await reading
    } finally {
      this.#readingFolders.delete(folder)
      await removeFolder(folder)
    }
  }
}

export class PatchrightSession implements BrowserSession {
  readonly context: BrowserContext
  readonly pid: number | null
  readonly hasWindow: boolean
  readonly #userDataDir: string
  /** The file of the browser that runs in the folder, if it is known. */
  readonly #file: string | null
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
    file: string | null,
  ) {
    this.context = context
    this.pid = pid
    this.hasWindow = !options.headless
    this.#userDataDir = options.userDataDir
    this.#file = file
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

  static async start(context: BrowserContext, options: LaunchOptions, downloadsPath: string, file: string | null): Promise<PatchrightSession> {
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
    const pid = await findBrowserPid(options.userDataDir, file)
    const session = new PatchrightSession(context, ended, pid, options, downloadsPath, file)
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
    if (!(await within(this.#unlessGone(this.#showAnyTab()), SHOW_LIMIT_MS))) throw browserSilent()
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
      throw browserSilent()
    }
    return opening
  }

  async closeTab(page: Page): Promise<void> {
    if (page.isClosed() || this.#closing) return
    // One look at a time. Two at once would each count on the other's tab and leave none. The closes
    // themselves run side by side, because a page that hangs takes a while.
    const replaced = this.#replacing.then(async () => {
      if (!(await within(this.#replaceLastTab(page), CLOSE_TAB_LIMIT_MS))) throw browserSilent()
    })
    this.#replacing = replaced.catch(() => {})
    try {
      await replaced
    } catch (error) {
      // The tab goes with the browser then.
      if (!this.#closing && !this.#isOver) throw error
    }
    if (this.#closing || this.#isOver) return
    if (!(await this.#closePages([page], CLOSE_TAB_LIMIT_MS))) throw withCode('the tab does not close', 'tab_not_closing')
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
    const pid = this.pid ?? findBrowserPidNow(this.#userDataDir, this.#file)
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
    await this.#checkEnd(page)
    return page
  }

  /**
   * Throws when a new tab is closed because its browser ends. After an error the caller starts another one. The other
   * calls that open a tab in the profile wait for this second. Another tab that is still open does not show that the
   * browser lives: a quit closes the tabs one after another, and one whose page stands still stays for half a second.
   */
  async #checkEnd(page: Page): Promise<void> {
    if (page.isClosed() && ((await within(this.#over, QUIT_MS)) || this.isClosing)) throw new Error('the browser has ended')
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
    const cameClosed = page.isClosed()
    // In this order: #adopt sees the new tab too and must not take it for a popup.
    this.#agentPages.add(page)
    await this.#remember(page)
    // The browser can begin to end while it says the id. A tab that came closed has had its second.
    if (!cameClosed) await this.#checkEnd(page)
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
      this.#signalEnd()
      // Only the process counts from here on. The close of the library may never settle.
      hasEnded = await within(this.#exited, CLOSE_LIMIT_MS - CLOSE_ASK_MS)
      // The next open does not have to wait for this. When the browser goes on, the kill below ends its helpers too.
      if (hasEnded && this.pid !== null) void endHelpers(this.pid, this.#userDataDir)
    }
    if (!hasEnded) {
      log.warn('the browser did not close in time and is killed', { pid: this.pid })
      this.kill()
    }
    await this.#ended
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
  const isKept = (page: Page): boolean => [keepFrameSessions(page), keepFrameObjects(page), dropLateObjects(page), noticeReplacedDocuments(page)].every(Boolean)
  // Each page is asked, because one that is there already has sessions to listen on.
  if (context.pages().map(isKept).includes(true)) return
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
async function findBrowserPid(userDataDir: string, file: string | null): Promise<number | null> {
  const output = await readProcesses()
  return output === null ? null : foundPid(output, userDataDir, file)
}

/** What ps prints. Null when it can not be read. */
async function readProcesses(psArguments = PS_ARGUMENTS): Promise<string | null> {
  try {
    return (await promisify(execFile)('ps', psArguments, PS_OPTIONS)).stdout
  } catch (error) {
    log.warn('the process list was not read', errorFields(error))
    return null
  }
}

/** The same without a pause, for the moments before the engine ends. */
function findBrowserPidNow(userDataDir: string, file: string | null): number | null {
  try {
    return foundPid(execFileSync('ps', PS_ARGUMENTS, PS_OPTIONS), userDataDir, file)
  } catch (error) {
    log.warn('the process list was not read', errorFields(error))
    return null
  }
}

function foundPid(psOutput: string, userDataDir: string, file: string | null): number | null {
  const pid = parseBrowserPid(psOutput, userDataDir, file)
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

/**
 * The helper processes of a browser, from what ps prints with the process group in the second column. `browser` is
 * the process id of the browser, which is also the id of its group. The system gives that id to no other process
 * while a member of the group lives. So a program with the same arguments and another browser on the same folder or
 * on a copy of it stay out. ps prints a path of plain letters as it is, so such a folder has to be there exactly. A
 * folder with another letter is also looked for by the last part of its path. A process in the group that runs on a
 * copy of that folder would then be taken for a helper. The engine starts no such process.
 */
export function parseHelperPids(psOutput: string, browser: number, userDataDir: string): number[] {
  const inGroup = linesOfGroup(psOutput, browser)
  const named = PLAIN.test(userDataDir) ? inGroup.filter((line) => line.includes(`${FOLDER_FLAG}${userDataDir} `)) : linesOfFolder(inGroup, userDataDir)
  return named.filter(hasType).map((line) => Number.parseInt(line, 10))
}

/** A text that ps prints as it is. */
const PLAIN = /^[\x20-\x7e]*$/

/** The other processes in the group of a browser, from what ps prints with the process group in the second column. */
function linesOfGroup(psOutput: string, browser: number): string[] {
  return psOutput
    .split('\n')
    .map((line) => `${line} `)
    .filter((line) => {
      const [pid, group] = line.trimStart().split(/\s+/, 2).map(Number)
      return group === browser && pid !== browser
    })
}

const hasType = (line: string): boolean => line.includes(' --type=')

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

function killBrowserOf(userDataDir: string, file: string | null): void {
  const pid = findBrowserPidNow(userDataDir, file)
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
 * Kills the helper processes that are still there a moment after their browser. One by one, so that nothing else in
 * the group is hit. Never rejects.
 */
async function endHelpers(browser: number, userDataDir: string): Promise<void> {
  await sleep(HELPER_END_MS, undefined, { ref: false })
  const output = await readProcesses(PS_GROUP_ARGUMENTS)
  if (output === null) return
  const helpers = parseHelperPids(output, browser, userDataDir)
  const typed = linesOfGroup(output, browser).filter(hasType).length
  if (helpers.length === 0 && typed > 0) {
    log.warn('processes in the group of a browser that has ended are left because none of them names its folder', { count: typed })
  }
  let count = 0
  for (const pid of helpers) {
    try {
      process.kill(pid, 'SIGKILL')
      count++
    } catch {
      // The process has just ended.
    }
  }
  if (count > 0) log.warn('processes of a browser that were left after its end are ended', { count })
}

/** The log leaves out the message of an error and shows its code. */
function withCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function browserSilent(): Error {
  return withCode('the browser does not answer', 'browser_no_answer')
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
