import type { ToolName } from './failures.ts'

const MINUTE = 60_000

export interface Times {
  /** What the engine gives a call that opens a page, one that reads and one that acts. */
  openMs: number
  readMs: number
  actMs: number
  /** What it adds for a challenge: for one that passes by itself and for one that the user solves. */
  challengeGraceMs: number
  challengeMs: number
  /** How long each question waits when the call names no time. */
  questionMs: number
  /** For a call that the engine answers at once. */
  shortMs: number
  /** What a capture asks the engine for. */
  captureMs: number
  /** Added to the time of the engine, so that its own answer comes first. */
  spareMs: number
}

/** The first six are the engine's. The client can't import them, so a test compares both sides. */
export const TIMES: Times = {
  openMs: 30_000,
  readMs: 60_000,
  // The most that the engine takes. A list of actions that runs out of time loses its tab.
  actMs: 300_000,
  challengeGraceMs: 8_000,
  challengeMs: 120_000,
  questionMs: 2 * MINUTE,
  shortMs: 30_000,
  // More than the engine gives by itself. A long page is scrolled first and can wait for other captures.
  captureMs: 180_000,
  spareMs: 30_000,
}

/** The time for all questions of a call that names one. */
export function questionTime(minutes: number): number {
  return minutes * MINUTE
}

/** How long a tool waits for its answer. `questionMinutes` is null when each question has the engine's time. */
export function answerTime(tool: ToolName, times: Times, questionMinutes: number | null, actions: number): number {
  const rest = times.challengeGraceMs + times.challengeMs + times.spareMs
  switch (tool) {
    case 'open':
      return times.openMs + rest
    case 'read':
      return times.readMs + rest
    case 'capture':
      return times.captureMs + rest
    case 'act':
      return times.actMs + (questionMinutes === null ? actions * times.questionMs : questionTime(questionMinutes)) + rest
    default:
      return times.shortMs
  }
}
