/** The limits of the API. A test can shorten each of them. */
export interface Limits {
  /** Agents can't create a profile when there are this many. The user can. */
  profiles: number
  /** Tabs that agents may have open in one profile. */
  tabsPerProfile: number
  /** An agent's tab closes after this time without a call. */
  idleTabMs: number
  /** How long a question to the user stays open. */
  approvalMs: number
  /** The deadline of a navigation when the call names none. */
  navigationMs: number
  /** The deadline of a capture when the call names none. */
  captureMs: number
  /** The longest deadline a call may ask for. */
  maxJobMs: number
  /** The longest time a call may ask to wait for the user to solve a challenge. */
  maxChallengeMs: number
  /** How many times and how long a page is scrolled before a capture to make it load its rest. */
  lazySteps: number
  lazyMs: number
  /** How long a capture waits at the end of the page for images and the network. */
  settleMs: number
  /** The network counts as quiet after this time without a request. */
  quietMs: number
  /** Captures that may take their picture or print at the same time, in all profiles together. */
  capturesAtOnce: number
  /** A PNG ends here, in CSS pixels. */
  maxCaptureWidth: number
  maxCaptureHeight: number
  /** A tall PNG is taken in parts of this height, in device pixels. */
  sliceHeight: number
  /** The most device pixels in one part. From about 128 million on, Chromium leaves areas empty. */
  slicePixels: number
}

export const DEFAULT_LIMITS: Limits = {
  profiles: 100,
  tabsPerProfile: 20,
  idleTabMs: 30 * 60_000,
  approvalMs: 120_000,
  navigationMs: 30_000,
  captureMs: 60_000,
  maxJobMs: 300_000,
  maxChallengeMs: 600_000,
  lazySteps: 60,
  lazyMs: 30_000,
  settleMs: 5_000,
  quietMs: 500,
  capturesAtOnce: 2,
  maxCaptureWidth: 16_384,
  maxCaptureHeight: 50_000,
  sliceHeight: 8_000,
  slicePixels: 32_000_000,
}
