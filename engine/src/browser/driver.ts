import type { KeychainMode } from '../profiles.ts'

export interface LaunchOptions {
  userDataDir: string
  /** Where downloads from the user's own tabs are saved. */
  downloadsDir: string
  sandbox: boolean
  keychain: KeychainMode
}

/** Everything the engine needs from a browser. Another browser means another implementation. */
export interface BrowserDriver {
  /** Installed means that the exact build this driver needs is on disk. */
  status(): Promise<{ installed: boolean }>
  install(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void>
  /** Rejects with a LaunchError. */
  launch(options: LaunchOptions): Promise<BrowserSession>
  /** Kills the browser on this profile folder at once, also when its launch has not returned yet. */
  kill(userDataDir: string): void
}

export interface BrowserSession {
  readonly pid: number | null
  /** Brings a window to the front. Opens one if none is left. Rejects when the browser has ended. */
  show(): Promise<void>
  /** Keeps the window out of the way while an agent works. */
  background(): Promise<void>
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
  | 'timeout'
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
