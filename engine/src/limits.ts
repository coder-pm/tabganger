import { SEND_MS } from './sending.ts'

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
  /** The longest time a call may ask to wait for the answers to its questions. */
  maxApprovalMs: number
  /**
   * How long a call waits for an open question on its tab to end before it gets `approval_pending`. A question whose
   * client has just gone away is over in a moment.
   */
  pendingMs: number
  /** How long the engine does not ask again about a press that the user did not allow. */
  denialMs: number
  /** The deadline of a navigation when the call names none. */
  navigationMs: number
  /** The deadline of a capture when the call names none. */
  captureMs: number
  /** The deadline of reading a page or of a list of actions when the call names none. */
  actionMs: number
  /** The longest deadline a call may ask for. */
  maxJobMs: number
  /** How long a challenge may take to pass by itself before the user is needed. */
  challengeGraceMs: number
  /** How long a call waits for the user to solve a challenge when it names no time. */
  challengeMs: number
  /** The longest time a call may ask to wait for the user to solve a challenge. */
  maxChallengeMs: number
  /** The time between two looks while a call waits for the end of a challenge. */
  challengeLookMs: number
  /** The same after the call has ended, and how long that goes on. */
  challengeLateLookMs: number
  challengeLateMs: number
  /** How long and how much of the body of a request that is refused is read before the answer. */
  refusedBodyMs: number
  refusedBodyBytes: number
  /** The activity log starts a new file when it is larger than this. */
  activityMaxBytes: number
  /** Actions in one call. */
  actionsPerCall: number
  /** Fields in one call that fills a form. */
  fieldsPerForm: number
  /** The text of a page is cut after this many characters. */
  textLength: number
  /** The longest wait that an action may ask for. */
  waitMs: number
  /** The largest file an action may upload, in bytes. */
  uploadBytes: number
  /** How long and at how many entries the engine looks whether a file is one of its data folder. */
  uploadCheckMs: number
  uploadCheckEntries: number
  /** How long an action waits for its element to be visible, enabled and not covered. */
  readyMs: number
  /** How long a click waits at most for the browser to draw the page. */
  drawnMs: number
  /** Kept from the time of a call, so that an action that fails can still say why. */
  spareMs: number
  /**
   * How long the look at an element that did not stand still may take at most. A call with less time left has a shorter
   * look or none. A page that is busy at that moment does not say whether the element is visible. The answer is then that
   * it is hidden or moves.
   */
  lookMs: number
  /** How long an action waits for a page or a tab that it has opened. */
  arriveMs: number
  /** Time for the page to react to an action. */
  reactMs: number
  /** How long the page is watched after the last action, for a form that a script sends a moment later. */
  submitMs: number
  /** How long an error of a call waits after its last input for what the page sends late. */
  sendMs: number
  /** How long the guard stays in a tab after a call while the tab is on its way to another page. */
  stayMs: number
  /** How long the guard holds forms in a new document that the engine does not reach. */
  guardLeaseMs: number
  /** All pauses of the mouse and the keyboard are multiplied by this. */
  pace: number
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
  maxApprovalMs: 1_500_000,
  pendingMs: 250,
  denialMs: 60_000,
  navigationMs: 30_000,
  captureMs: 60_000,
  actionMs: 60_000,
  maxJobMs: 300_000,
  challengeGraceMs: 8_000,
  challengeMs: 120_000,
  maxChallengeMs: 600_000,
  challengeLookMs: 1_000,
  challengeLateLookMs: 30_000,
  challengeLateMs: 15 * 60_000,
  refusedBodyMs: 2_000,
  refusedBodyBytes: 16 * 1024 * 1024,
  activityMaxBytes: 5 * 1024 * 1024,
  actionsPerCall: 50,
  fieldsPerForm: 100,
  textLength: 200_000,
  waitMs: 30_000,
  uploadBytes: 100 * 1024 * 1024,
  uploadCheckMs: 20_000,
  uploadCheckEntries: 2_000_000,
  readyMs: 5_000,
  drawnMs: 30_000,
  spareMs: 250,
  lookMs: 500,
  arriveMs: 5_000,
  reactMs: 100,
  submitMs: 500,
  sendMs: SEND_MS,
  stayMs: 5_000,
  guardLeaseMs: 10_000,
  pace: 1,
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
