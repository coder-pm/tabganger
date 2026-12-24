import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame, Page, Request } from 'patchright'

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
}

/** Only frames inside of a page. The main frame can always be asked. */
const moves = new WeakMap<Frame, Move>()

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
    if (frame !== page.mainFrame()) moves.set(frame, { next: null, settled: null })
  })
}

/** Whether a page inside of the frame is on its way to another one. */
export function isMoving(frame: Frame): boolean {
  return Boolean(moves.get(frame)?.next)
}

/** Resolves when the frame can be asked. Every call to a frame comes through here. Never rejects. */
export async function settled(frame: Frame): Promise<void> {
  // The frame can move on while its last move is looked at.
  while (frame.parentFrame()) {
    const move = moveOf(frame)
    await (move.settled ??= untilSettled(frame))
    if (moves.get(frame) === move) return
  }
}

function moveOf(frame: Frame): Move {
  const move = moves.get(frame) ?? { next: null, settled: null }
  moves.set(frame, move)
  return move
}

/** Asks the browser for the session of the frame until it has one or is a part of the one around it. */
async function untilSettled(frame: Frame): Promise<void> {
  const page = frame.page()
  const end = performance.now() + SETTLE_LIMIT_MS
  while (!frame.isDetached() && !page.isClosed() && performance.now() < end) {
    try {
      const session = await page.context().newCDPSession(frame)
      session.detach().catch(() => {})
      return
    } catch (error) {
      if (error instanceof Error && error.message.includes(NO_SESSION)) return
      await sleep(POLL_MS)
    }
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
