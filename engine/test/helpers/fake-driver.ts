import { EventEmitter } from 'node:events'
import type { BrowserDriver, BrowserSession, LaunchOptions } from '../../src/browser/driver.ts'
import type { BrowserKind } from '../../src/profiles.ts'

type Page = Awaited<ReturnType<BrowserSession['openTab']>>

/** The least that a tab needs to open a page. A test replaces the part that should go wrong. */
export function fakePage(parts: Partial<Page> = {}): Page {
  const page = {
    isClosed: () => false,
    goto: () => Promise.resolve(null),
    evaluate: () => Promise.resolve({ title: 'Fake', status: 200 }),
    url: () => 'http://127.0.0.1/',
    ...parts,
  }
  return Object.assign(new EventEmitter(), page) as unknown as Page
}

export class FakeSession implements BrowserSession {
  readonly pid = 4242
  hasWindow = true
  shown = 0
  closes = 0
  kills = 0
  /** Set to make close() wait until the browser ends some other way. */
  stuck = false
  /** How many tabs were asked for and how many were closed again. */
  opened = 0
  closed = 0
  /** The fake has no pages of its own. Tests that need a real one use a real browser. */
  newTab: () => Promise<Page> = () => Promise.reject(new Error('the fake browser has no tabs'))
  /** Set to make kill() do nothing. */
  unkillable = false
  readonly #listeners: Array<() => void> = []
  #ended = false

  show(): Promise<void> {
    if (this.#ended) return Promise.reject(new Error('ended'))
    this.shown++
    return Promise.resolve()
  }

  showTab(): Promise<void> {
    return Promise.resolve()
  }

  background(): Promise<void> {
    return Promise.resolve()
  }

  openTab(): Promise<Page> {
    this.opened++
    return this.newTab()
  }

  closeTab(): Promise<void> {
    this.closed++
    return Promise.resolve()
  }

  onPopup(): void {}

  isOpening(): boolean {
    return false
  }

  get isClosing(): boolean {
    return this.closes > 0
  }

  endedByItself(): Promise<boolean> {
    return Promise.resolve(this.#ended && this.closes === 0)
  }

  close(): Promise<void> {
    this.closes++
    if (this.stuck) return new Promise((resolve) => this.onClosed(resolve))
    this.end()
    return Promise.resolve()
  }

  kill(): void {
    this.kills++
    if (!this.unkillable) this.end()
  }

  onClosed(listener: () => void): void {
    if (this.#ended) queueMicrotask(listener)
    else this.#listeners.push(listener)
  }

  /** What happens when the user closes the last tab. */
  end(): void {
    if (this.#ended) return
    this.#ended = true
    for (const listener of this.#listeners) listener()
  }
}

/** Stands in for the browser. Launches and downloads wait until the test lets them go on. */
export class FakeDriver implements BrowserDriver {
  installed = true
  launches: LaunchOptions[] = []
  sessions: FakeSession[] = []
  /** The profile folders whose browser was killed during its launch, with its kind. */
  kills: Array<{ userDataDir: string; browser: BrowserKind }> = []
  onKill: () => void = () => {}
  onLaunch: (session: FakeSession) => void = () => {}
  beforeLaunch: () => Promise<void> = () => Promise.resolve()
  installs = 0
  onInstall: (onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<void> = () =>
    Promise.resolve()

  onStatus: () => Promise<void> = () => Promise.resolve()

  async status(): Promise<{ installed: boolean }> {
    await this.onStatus()
    return { installed: this.installed }
  }

  install(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
    this.installs++
    return this.onInstall(onProgress, signal)
  }

  async launch(options: LaunchOptions): Promise<BrowserSession> {
    this.launches.push(options)
    await this.beforeLaunch()
    const session = new FakeSession()
    session.hasWindow = !options.headless
    this.sessions.push(session)
    this.onLaunch(session)
    return session
  }

  kill(userDataDir: string, browser: BrowserKind): void {
    this.kills.push({ userDataDir, browser })
    this.onKill()
  }
}
