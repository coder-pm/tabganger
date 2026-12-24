/** The limits of the API. A test can shorten each of them. */
export interface Limits {
  /** Tabs that agents may have open in one profile. */
  tabsPerProfile: number
  /** An agent's tab closes after this time without a call. */
  idleTabMs: number
  /** How long a question to the user stays open. */
  approvalMs: number
  /** The deadline of a navigation when the call names none. */
  navigationMs: number
  /** The longest deadline a call may ask for. */
  maxJobMs: number
  /** The longest time a call may ask to wait for the user to solve a challenge. */
  maxChallengeMs: number
}

export const DEFAULT_LIMITS: Limits = {
  tabsPerProfile: 20,
  idleTabMs: 30 * 60_000,
  approvalMs: 120_000,
  navigationMs: 30_000,
  maxJobMs: 300_000,
  maxChallengeMs: 600_000,
}
