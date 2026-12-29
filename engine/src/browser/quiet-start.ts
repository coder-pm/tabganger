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
// `late-objects.ts` and in `identity.ts`. The file goes when Patchright can start a browser in the background.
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

/**
 * Changes the library once for the whole process, so that a browser that starts with `NO_FIRST_WINDOW` gets its
 * first tab. Returns whether it is changed. Never throws: with a library of another shape it changes nothing and
 * warns once.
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
    if (!Array.isArray(given) || !given.includes(NO_FIRST_WINDOW)) return browser
    const session = field(browser, '_session')
    // Thrown and not caught: the library then ends the browser and the start fails. Without the tab it would wait.
    if (!hasMethods(session, 'send')) throw new Error('the browser library has no connection to the browser')
    await (session as RootSession).send('Target.createTarget', QUIET_TAB)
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
