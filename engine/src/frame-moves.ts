import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame, Page, Request } from 'patchright'
import { within } from './time.ts'

const POLL_MS = 10
/** After this long the frame is asked anyway. If it still can't be reached, that call fails and says so. */
const SETTLE_LIMIT_MS = 2_000
/** What the browser library says about a frame that has no session of its own. */
const NO_SESSION = 'does not have a separate CDP session'

interface Move {
  /** The request for the page that comes next in the frame. */
  next: Request | null
  /** Set once the frame can be asked after its last move. */
  settled: Promise<void> | null
  /** Keeps the focus emulation on. Null for a frame that is a part of the session around it and for one of a service. */
  session: CDPSession | null
}

/** Only frames inside of a page. The main frame can always be asked. */
const moves = new WeakMap<Frame, Move>()
/** The end of the sessions that were given back in each page. None of them rejects. */
const released = new WeakMap<Page, Promise<unknown>>()

/**
 * Notes when the frames of a page go to another one. A frame that comes back from another site to the one
 * of its page has the session of the process it was in for a moment longer. The browser library keeps the
 * failure of a question that comes in this moment, and nothing reaches the frame any more until it loads
 * another page. So `settled` waits for the end of that moment.
 */
export function watchMoves(page: Page): void {
  page.on('request', (request) => {
    const frame = request.isNavigationRequest() ? frameOf(request) : null
    if (frame && frame !== page.mainFrame()) moveOf(frame).next = request
  })
  page.on('requestfailed', (request) => {
    const frame = frameOf(request)
    const move = frame && moves.get(frame)
    if (move?.next === request) move.next = null
  })
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) return
    release(page, frame)
    moves.set(frame, { next: null, settled: null, session: null })
  })
  page.on('framedetached', (frame) => release(page, frame))
  page.on('close', () => {
    for (const frame of page.frames()) release(page, frame)
  })
}

/** Whether a page inside of the frame is on its way to another one. */
export function isMoving(frame: Frame): boolean {
  return Boolean(moves.get(frame)?.next)
}

/**
 * Resolves when the frame can be asked. Every call to a frame comes through here. Never rejects. A frame
 * of a challenge service is waited for and gets no focus emulation. The caller says which one that is,
 * because the file that knows the services needs this one.
 */
export async function settled(frame: Frame, isService: (frame: Frame) => boolean): Promise<void> {
  // The frame can move on while its last move is looked at.
  while (frame.parentFrame()) {
    const move = moveOf(frame)
    const waited = (move.settled ??= untilSettled(frame, move, isService))
    await waited
    if (moves.get(frame) === move && (move.settled === waited || move.settled === null)) return
  }
}

function moveOf(frame: Frame): Move {
  const move = moves.get(frame) ?? { next: null, settled: null, session: null }
  moves.set(frame, move)
  return move
}

/** Asks the browser for the session of the frame until it has one or is a part of the one around it. */
async function untilSettled(frame: Frame, move: Move, isService: (frame: Frame) => boolean): Promise<void> {
  const page = frame.page()
  const end = performance.now() + SETTLE_LIMIT_MS
  while (!frame.isDetached() && !page.isClosed() && performance.now() < end) {
    try {
      const session = await page.context().newCDPSession(frame)
      const isHere = moves.get(frame) === move && !frame.isDetached() && !page.isClosed()
      if (isHere && !move.next && !isService(frame)) {
        move.session = session
        return await emulateFocus(page, session)
      }
      session.detach().catch(() => {})
      // The next page can be one of a service. If it never comes, the next call asks for this one again.
      if (!isService(frame)) move.settled = null
      return
    } catch (error) {
      if (error instanceof Error && error.message.includes(NO_SESSION)) return
      await sleep(POLL_MS)
    }
  }
}

/**
 * Makes the frame say that it has the focus when it has the one of its page, also while the user works in
 * another window. The browser library does this for the session of the main frame only. It lasts as long
 * as the session. Never rejects: without it the frame says what the screen says.
 */
async function emulateFocus(page: Page, session: CDPSession): Promise<void> {
  // The end of a session turns it off, also when that comes after another one has turned it on.
  const turnedOn = Promise.resolve(released.get(page)).then(() => session.send('Emulation.setFocusEmulationEnabled', { enabled: true }))
  // A frame that hangs does not answer.
  await within(turnedOn, SETTLE_LIMIT_MS).catch(() => {})
}

/** Gives the session of a frame back that goes to another page or is gone. */
function release(page: Page, frame: Frame): void {
  const move = moves.get(frame)
  const session = move?.session
  if (!session) return
  const before = released.get(page)
  move.session = null
  released.set(page, session.detach().catch(() => {}).then(() => before))
  // Frames of one site share the emulation, so it is off for the others now too.
  for (const other of page.frames()) {
    const kept = moves.get(other)
    if (kept?.session) kept.settled = emulateFocus(page, kept.session)
  }
}

function frameOf(request: Request): Frame | null {
  try {
    return request.frame()
  } catch {
    // The frame of a request can be gone already.
    return null
  }
}
