import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, Frame, Page, Request } from 'patchright'
import { within } from './time.ts'
import { siteOf } from './urls.ts'

const POLL_MS = 10
/** After this long the frame is asked anyway. If it still can't be reached, that call fails and says so. */
const SETTLE_LIMIT_MS = 2_000
/** What the browser library says about a frame that has no session of its own. */
const NO_SESSION = 'does not have a separate CDP session'

/**
 * Whether a frame is a part of a challenge service, now or once it is at this address. The caller brings it,
 * because the file that knows the services needs this one.
 */
type IsService = (frame: Frame, address?: string) => boolean

interface Move {
  /** The request for the page that comes next in the frame. */
  next: Request | null
  /** Set once the frame can be asked after its last move. Null when the next call has to look again. */
  settled: Promise<void> | null
  /**
   * Keeps the focus emulation on. Null for a frame that is a part of the session around it, for one of a
   * service and for one of the same site as a frame of a service.
   */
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
 *
 * Frames of one site share the focus emulation. So when a frame goes to a service, all others of the site of
 * the service give their sessions back before the page of the service starts. The browser keeps the session
 * of the frame itself until its next page is there.
 */
export function watchMoves(page: Page, isService: IsService): void {
  page.on('request', (request) => {
    const frame = request.isNavigationRequest() ? frameOf(request) : null
    if (!frame || frame === page.mainFrame()) return
    moveOf(frame).next = request
    if (isService(frame, request.url())) release(page, framesOfSite(page, siteOfFrame(frame, request.url())).filter((one) => one !== frame))
  })
  page.on('requestfailed', (request) => {
    const frame = frameOf(request)
    const move = frame && moves.get(frame)
    if (move?.next === request) move.next = null
  })
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) return
    // Not every page comes with a request.
    release(page, isService(frame) ? [frame, ...framesOfSite(page, siteOfFrame(frame))] : [frame])
    // A page that changes only its own address, for example its hash, tells the same. The next one is still coming then.
    const next = moves.get(frame)?.next ?? null
    const isHere = next === null || withoutHash(next.url()) === withoutHash(frame.url())
    moves.set(frame, { next: isHere ? null : next, settled: null, session: null })
  })
  page.on('framedetached', (frame) => release(page, [frame]))
  page.on('close', () => release(page, page.frames()))
}

/** Whether a page inside of the frame is on its way to another one. */
export function isMoving(frame: Frame): boolean {
  return Boolean(moves.get(frame)?.next)
}

/**
 * Resolves when the frame can be asked. Every call to a frame comes through here. Never rejects. A frame
 * of a challenge service is waited for and gets no focus emulation.
 */
export async function settled(frame: Frame, isService: IsService): Promise<void> {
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
async function untilSettled(frame: Frame, move: Move, isService: IsService): Promise<void> {
  const page = frame.page()
  const end = performance.now() + SETTLE_LIMIT_MS
  while (!frame.isDetached() && !page.isClosed() && performance.now() < end) {
    try {
      const session = await page.context().newCDPSession(frame)
      const isHere = moves.get(frame) === move && !frame.isDetached() && !page.isClosed()
      if (isHere && !move.next && !isService(frame) && !isBesideService(frame, isService)) {
        move.session = session
        return await emulateFocus(page, session)
      }
      session.detach().catch(() => {})
      // The next page can be one of a service. If it never comes or if the frame of the service goes away,
      // the next call asks for this one again.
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

/**
 * Whether a frame of a service is or is about to be on the page and would share the focus emulation with this one.
 * Then this one has none.
 */
export function isBesideService(frame: Frame, isService: IsService): boolean {
  const site = siteOfFrame(frame)
  return frame.page().frames().some((one) =>
    [one.url(), moves.get(one)?.next?.url()].some((address) => address !== undefined && isService(one, address) && siteOfFrame(one, address) === site),
  )
}

function framesOfSite(page: Page, site: string | null): Frame[] {
  return page.frames().filter((frame) => siteOfFrame(frame) === site)
}

/** The site of a frame at this address. One without a host, such as "about:srcdoc", counts as one of the frame around it. */
function siteOfFrame(frame: Frame, address = frame.url()): string | null {
  const around = frame.parentFrame()
  return siteOf(address) ?? (around && siteOfFrame(around))
}

/** The address of a request has no hash. That of a frame can have one. */
function withoutHash(address: string): string {
  return address.split('#', 1)[0] ?? ''
}

/** Gives the sessions of frames back that go to another page, are gone or must not have the focus emulation. */
function release(page: Page, frames: Frame[]): void {
  const sessions: CDPSession[] = []
  for (const frame of frames) {
    const move = moves.get(frame)
    if (!move?.session) continue
    sessions.push(move.session)
    move.session = null
    move.settled = null
  }
  if (sessions.length === 0) return
  released.set(page, Promise.all([released.get(page), ...sessions.map((session) => session.detach().catch(() => {}))]))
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
