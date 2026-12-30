import type { Page } from 'patchright'
import type { BrowserKind, KeychainMode } from '../profiles.ts'

export interface LaunchOptions {
  userDataDir: string
  /** Where downloads from the user's own tabs are saved. */
  downloadsDir: string
  sandbox: boolean
  keychain: KeychainMode
  /** Starts the browser without a window. */
  headless: boolean
  browser: BrowserKind
}

/** Everything the engine needs from a browser. Another browser means another implementation. */
export interface BrowserDriver {
  /** About the browser of Tabganger. Installed means that the exact build this driver needs is on disk. */
  status(): Promise<{ installed: boolean }>
  install(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void>
  /** Rejects with a LaunchError. */
  launch(options: LaunchOptions): Promise<BrowserSession>
  /** Kills the browser on this profile folder at once, also when its launch has not returned yet. */
  kill(userDataDir: string, browser: BrowserKind): void
}

export interface BrowserSession {
  readonly pid: number | null
  /** Without one, `show` and `showTab` have nothing to show and are not called. */
  readonly hasWindow: boolean
  /** Brings a window to the front. Opens one if none is left. Rejects when the browser has ended. */
  show(): Promise<void>
  /** Brings the window to the front with this tab in it. Rejects when the tab does not answer. */
  showTab(page: Page): Promise<void>
  /** Keeps the window out of the way while an agent works. */
  background(): Promise<void>
  /**
   * Opens a tab for an agent. In such a tab, and in every tab its pages open, dialogs are answered at
   * once and downloads are cancelled. Rejects when the browser has ended or does not answer.
   */
  openTab(): Promise<Page>
  /**
   * Closes a tab. The last tab of the browser is replaced by an empty one, because a browser without a
   * tab ends by itself or is closed. Rejects when the tab does not close in time.
   */
  closeTab(page: Page): Promise<void>
  /**
   * Calls the listener for every tab that a page in an agent's tab opens. The opener may be closed
   * by then. It is null when it closed itself before the engine knew it.
   */
  onPopup(listener: (opener: Page | null, popup: Page) => void): void
  /** Whether this agent's tab has opened a tab that the listener has not heard of yet. */
  isOpening(page: Page): boolean
  /** Whether `close` was called, by the engine or by the session itself. */
  readonly isClosing: boolean
  /**
   * Whether the browser has ended, or is ending, and `close` was not called. A tab that closes can be the
   * first news of that, so a browser that is still there is asked once. Never rejects.
   */
  endedByItself(): Promise<boolean>
  /** Resolves when the browser process is gone. Safe to call more than once. */
  close(): Promise<void>
  /** Ends the browser at once with SIGKILL. Fresh cookies are lost, so this is the last resort. */
  kill(): void
  /** Calls the listener once, after the browser process is gone, whoever ended it. */
  onClosed(listener: () => void): void
}

export type LaunchFailure =
  | 'sandbox'
  | 'profile_in_use'
  | 'profile_not_writable'
  | 'missing_libraries'
  | 'no_display'
  | 'timeout'
  /** Google Chrome is not at its usual place. */
  | 'chrome_missing'
  /** Google Chrome was started and did not answer in time. */
  | 'chrome_no_answer'
  /** The start was ended before it had started its browser. */
  | 'stopped'
  | 'unknown'

/** Carries a reason from a fixed list. The browser library's own message can hold private data. */
export class LaunchError extends Error {
  readonly reason: LaunchFailure

  constructor(reason: LaunchFailure) {
    super(`launch failed: ${reason}`)
    this.name = 'LaunchError'
    this.reason = reason
  }
}
