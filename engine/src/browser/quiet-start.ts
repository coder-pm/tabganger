// On macOS the first window of a browser comes to the front and takes the keyboard from what the user is doing.
// The switch `--no-startup-window` starts the browser without that window. The browser library waits for a first
// page after it has connected to a browser with a profile folder and has no option for one that comes later. Here
// that page is made in between, in a window that is made in the background.
//
// The library makes its browser object in the method `connectToTransport` of its browser type and waits for the
// page right after that. The switch belongs to the changed method: without it the start would wait for a page
// that never comes.
//
// Private names of the library are touched only here, in `frame-sessions.ts`, in `frame-objects.ts`, in
// `late-objects.ts`, in `identity.ts` and in `replaced-documents.ts`. The file goes when Patchright can start a browser
// in the background.
import type { BrowserType } from 'patchright'
import { log } from '../log.ts'
import { field, hasMethods } from './frame-sessions.ts'

/** Starts a browser without its first window. */
export const NO_FIRST_WINDOW = '--no-startup-window'

/** What `Target.createTarget` takes for a tab in a window of its own that does not come to the front. */
export const QUIET_TAB = { url: 'about:blank', newWindow: true, background: true }

/** The library's own object behind its browser type, with the private method that is used here. */
interface Launcher {
  connectToTransport: (this: unknown, ...args: unknown[]) => Promise<unknown>
}

/** The connection to the browser itself, which the library's browser object holds. */
interface RootSession {
  send(method: string, params: object): Promise<unknown>
}

const changed = new WeakSet<Launcher>()
let hasWarned = false
let hasWarnedOfConnection = false

/**
 * Changes the library once for the whole process, so that a browser that starts with `NO_FIRST_WINDOW` gets its
 * first tab. Returns whether it is changed. Never throws: with a library of another shape it changes nothing and
 * warns once.
 *
 * At each start the changed method reads the arguments of the browser from the options that the library gives it:
 * - With `NO_FIRST_WINDOW` among them it makes the first tab.
 * - Without it the browser makes its own first tab and the method adds nothing.
 * - When the arguments can not be read, it asks a browser with a profile folder whether it has a tab. When there is
 *   none, it warns and makes the first one. Without a connection to ask it on, it warns once and adds nothing. A
 *   browser without a profile folder needs no first tab.
 */
export function startQuietly(chromium: BrowserType): boolean {
  const launcher = findLauncher(chromium)
  if (!launcher) {
    if (!hasWarned) log.warn('the browser library is not as expected, a browser that starts comes to the front')
    hasWarned = true
    return false
  }
  if (changed.has(launcher)) return true
  const connect = launcher.connectToTransport
  launcher.connectToTransport = async function (...args) {
    const browser = await connect.apply(this, args)
    const given = field(field(args[1], 'originalLaunchOptions'), 'args')
    const isRead = Array.isArray(given)
    if (isRead ? !given.includes(NO_FIRST_WINDOW) : field(args[1], 'userDataDir') === undefined) return browser
    const session = field(browser, '_session')
    if (!hasMethods(session, 'send')) {
      // Thrown and not caught: the library then ends the browser and the start fails. Without the tab it would wait.
      if (isRead) throw new Error('the browser library has no connection to the browser')
      if (!hasWarnedOfConnection) log.warn('the browser library did not say how it starts the browser and has no connection to ask it')
      hasWarnedOfConnection = true
      return browser
    }
    const root = session as RootSession
    if (!isRead) {
      const { targetInfos } = (await root.send('Target.getTargets', {})) as { targetInfos: Array<{ type: string }> }
      if (targetInfos.some(({ type }) => type === 'page')) return browser
      log.warn('the browser library did not say how it starts the browser, which has no tab and gets its first one')
    }
    await root.send('Target.createTarget', QUIET_TAB)
    return browser
  }
  changed.add(launcher)
  return true
}

/** Null when anything on the way is not as expected. */
function findLauncher(chromium: BrowserType): Launcher | null {
  try {
    const connection = field(chromium, '_connection')
    if (!hasMethods(connection, 'toImpl')) return null
    const launcher = (connection as { toImpl(one: unknown): unknown }).toImpl(chromium)
    return hasMethods(launcher, 'connectToTransport') ? (launcher as Launcher) : null
  } catch {
    return null
  }
}
