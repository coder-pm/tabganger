import { setTimeout as sleep } from 'node:timers/promises'
import type { Page } from 'patchright'
import { ApiError, EndedError } from './api/errors.ts'
import type { BrowserSession } from './browser/driver.ts'
import { errorFields } from './errors.ts'
import { randomId } from './ids.ts'
import type { Step } from './jobs.ts'
import { Job, JobQueue, unlessAborted } from './jobs.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { within } from './time.ts'
import { sentToSignIn } from './urls.ts'

const READ_LIMIT_MS = 1_000
const READ_TRIES = 3
const STOP_LOADING_LIMIT_MS = 1_000
const ERROR_PAGE_LIMIT_MS = 1_000
const CLOSED_SIGN_MS = 250

const PAGE_FACTS = `({
  title: String(document.title),
  status: performance.getEntriesByType('navigation')[0]?.responseStatus,
})`

export interface TabView {
  id: string
  profileId: string
  url: string
  title: string
  /** The HTTP status of the page, or null when it did not come from a web server. */
  status: number | null
}

export interface Visit {
  /** Checked with parseWebUrl. */
  url: string
  allowLogin: boolean
  timeoutMs: number
}

export interface OpenPage {
  session: BrowserSession
  page: Page
}

interface Tab {
  readonly id: string
  readonly profileId: string
  readonly session: BrowserSession
  readonly page: Page
  readonly jobs: JobQueue
  /** Calls that run or wait. The tab is not idle while there is one. */
  calls: number
  idle: NodeJS.Timeout | undefined
  title: string
  status: number | null
  /** How often the browser has shown its own error page in this tab. */
  errorPages: number
}

interface Options {
  limits: Limits
  /** Opens an empty tab. Starts the profile's browser first if it does not run. */
  openPage: (profileId: string) => Promise<OpenPage>
}

/** The tabs of agents. Tabs the user opened are not in here. */
export class Tabs {
  readonly #limits: Limits
  readonly #openPage: Options['openPage']
  readonly #tabs = new Map<string, Tab>()
  /** Profile ids, one entry for each tab that is on its way. */
  #opening: string[] = []

  constructor({ limits, openPage }: Options) {
    this.#limits = limits
    this.#openPage = openPage
  }

  get count(): number {
    return this.#tabs.size
  }

  async list(profileId: string): Promise<TabView[]> {
    return Promise.all(
      this.#of(profileId).map(async (tab) => {
        try {
          // A page whose script loops never answers. What was last known has to do.
          await within(readPage(tab), READ_LIMIT_MS)
        } catch {
          // The page is changing or gone.
        }
        return view(tab)
      }),
    )
  }

  async open(profileId: string, visit: Visit, caller: AbortSignal): Promise<TabView> {
    if (this.#isFull(profileId)) {
      throw new ApiError(
        'too_many_tabs',
        `This profile already has ${this.#limits.tabsPerProfile} open tabs. Close one and try again.`,
      )
    }
    const job = new Job(caller, visit.timeoutMs)
    try {
      const tab = await this.#newTab(profileId, job)
      try {
        return await this.#visit(tab, job, visit)
      } catch (error) {
        if (error instanceof ApiError && error.code === 'login_required') throw error.withTab(tab.id)
        await this.#closeQuietly(tab)
        throw error
      }
    } finally {
      job.end()
    }
  }

  async navigate(tabId: string, visit: Visit, caller: AbortSignal): Promise<TabView> {
    const tab = this.#get(tabId)
    const job = new Job(caller, visit.timeoutMs)
    try {
      return await this.#visit(tab, job, visit)
    } catch (error) {
      throw error instanceof ApiError && this.#tabs.has(tabId) ? error.withTab(tabId) : error
    } finally {
      job.end()
    }
  }

  async close(tabId: string): Promise<void> {
    await this.#close(this.#get(tabId))
  }

  /** Takes in a tab that a page in an agent's tab has opened. */
  adopt(opener: Page, popup: Page): void {
    const tab = [...this.#tabs.values()].find(({ page }) => page === opener)
    if (!tab || popup.isClosed()) return
    const { profileId, session } = tab
    if (this.#isFull(profileId)) {
      log.warn('a tab opened by a page was closed, the profile has too many', { profileId })
      session.closeTab(popup).catch(logCloseFailure)
      return
    }
    this.#watchIdle(this.#add(profileId, { session, page: popup }))
  }

  /** Forgets the tabs of a profile whose browser is closing or gone, and ends their jobs. */
  endProfile(profileId: string): void {
    for (const tab of this.#of(profileId)) this.#forget(tab)
  }

  #of(profileId: string): Tab[] {
    return [...this.#tabs.values()].filter((tab) => tab.profileId === profileId)
  }

  #isFull(profileId: string): boolean {
    const opening = this.#opening.filter((id) => id === profileId).length
    return this.#of(profileId).length + opening >= this.#limits.tabsPerProfile
  }

  #get(tabId: string): Tab {
    const tab = this.#tabs.get(tabId)
    if (!tab) throw tabGone()
    return tab
  }

  async #newTab(profileId: string, job: Job): Promise<Tab> {
    this.#opening.push(profileId)
    try {
      const opening = this.#openPage(profileId)
      let opened: OpenPage
      try {
        opened = await unlessAborted(opening, job.signal)
      } catch (error) {
        // The tab may still come. Nobody waits for it any more.
        opening.then(({ session, page }) => session.closeTab(page)).catch(() => {})
        throw error
      }
      if (opened.page.isClosed()) throw tabGone()
      return this.#add(profileId, opened)
    } finally {
      this.#opening.splice(this.#opening.indexOf(profileId), 1)
    }
  }

  #add(profileId: string, { session, page }: OpenPage): Tab {
    const tab: Tab = {
      id: randomId('t'),
      profileId,
      session,
      page,
      jobs: new JobQueue(),
      calls: 0,
      idle: undefined,
      title: '',
      status: null,
      errorPages: 0,
    }
    this.#tabs.set(tab.id, tab)
    page.once('close', () => this.#forget(tab))
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && frame.url().startsWith('chrome-error:')) tab.errorPages++
    })
    return tab
  }

  /** Returns false when the tab was gone already. */
  #forget(tab: Tab): boolean {
    if (!this.#tabs.delete(tab.id)) return false
    clearTimeout(tab.idle)
    tab.jobs.close(tabGone())
    return true
  }

  async #close(tab: Tab): Promise<void> {
    if (!this.#forget(tab)) return
    try {
      await tab.session.closeTab(tab.page)
    } catch (error) {
      logCloseFailure(error)
      throw new ApiError('internal', 'The browser did not close the tab in time. Ask the user to close the profile.')
    }
  }

  async #closeQuietly(tab: Tab): Promise<void> {
    // The failure is in the log. The caller has an error of its own to report.
    await this.#close(tab).catch(() => {})
  }

  #watchIdle(tab: Tab): void {
    tab.idle = setTimeout(() => {
      log.info('a tab without calls is closed', { profileId: tab.profileId })
      void this.#closeQuietly(tab)
    }, this.#limits.idleTabMs)
  }

  async #visit(tab: Tab, job: Job, visit: Visit): Promise<TabView> {
    clearTimeout(tab.idle)
    tab.calls++
    try {
      return await tab.jobs.run(job, async (step) => {
        try {
          return await load(tab, step, visit)
        } catch (error) {
          // The next job must not start beside what is left of this one.
          if (error instanceof ApiError && error.code === 'timeout') await this.#closeQuietly(tab)
          else if (job.signal.aborted) await stopLoading(tab.page)
          throw error
        }
      })
    } finally {
      tab.calls--
      if (tab.calls === 0 && this.#tabs.has(tab.id)) this.#watchIdle(tab)
    }
  }
}

async function load(tab: Tab, step: Step, { url, allowLogin }: Visit): Promise<TabView> {
  const { page } = tab
  const { errorPages } = tab
  try {
    // The job has the deadline.
    await step(() => page.goto(url, { waitUntil: 'load', timeout: 0 }))
  } catch (error) {
    if (error instanceof ApiError) throw error
    const { name, message } = navigationFailure(error)
    if (name !== null && name !== 'ERR_ABORTED') {
      // The browser reports the failure before it shows its error page. A new navigation in between
      // would be cut off by that page.
      await step(() => untilErrorPage(tab, errorPages))
    } else {
      // A tab that is being closed looks the same for a moment.
      await step(() => sleep(CLOSED_SIGN_MS))
    }
    throw new ApiError('navigation_failed', message)
  }
  await step(() => readPage(tab))
  if (!allowLogin && sentToSignIn(url, page.url())) {
    throw new ApiError(
      'login_required',
      'The site sent the tab to a page to sign in. Ask the user to sign in there, then repeat the call on this tab. Send "allowLogin": true to get the page as it is.',
    )
  }
  return view(tab)
}

/** The message of the browser library has the URL in it. Only the name of the error may go out. */
function navigationFailure(error: unknown): { name: string | null; message: string } {
  const text = error instanceof Error ? error.message : ''
  if (text.startsWith('page.goto: Download is starting')) {
    return { name: null, message: 'This address is a download. Tabs of the API do not save downloads. Open another address.' }
  }
  const name = /^page\.goto: net::(ERR_[A-Z0-9_]+) at /.exec(text)?.[1] ?? null
  const reason = name === null ? '' : ` The browser reports net::${name}.`
  return { name, message: `The page could not be loaded.${reason} Check the address and try again.` }
}

async function untilErrorPage(tab: Tab, before: number): Promise<void> {
  const deadline = Date.now() + ERROR_PAGE_LIMIT_MS
  while (tab.errorPages === before && Date.now() < deadline) await sleep(10)
}

/**
 * Reads what the page is now, wherever the user or the page itself has moved the tab since the last
 * call. Runs apart from the scripts of the page, which can neither see nor change it.
 */
async function readPage(tab: Tab): Promise<void> {
  for (let n = 1; ; n++) {
    try {
      const { title, status } = await tab.page.evaluate<{ title: string; status: number | undefined }>(PAGE_FACTS)
      tab.title = title
      // The browser's own pages have the status 0.
      tab.status = status || null
      return
    } catch (error) {
      // A page that changes at this moment drops the question, so it is asked again.
      if (n === READ_TRIES || tab.page.isClosed()) throw error
    }
  }
}

/** Ends a load that nobody waits for any more. */
async function stopLoading(page: Page): Promise<void> {
  try {
    const stopped = async (): Promise<void> => {
      const protocol = await page.context().newCDPSession(page)
      await protocol.send('Page.stopLoading')
      await protocol.detach()
    }
    if (!(await within(stopped(), STOP_LOADING_LIMIT_MS))) log.warn('a page did not stop loading in time')
  } catch (error) {
    if (!page.isClosed()) log.warn('a page did not stop loading', errorFields(error))
  }
}

function view({ id, profileId, page, title, status }: Tab): TabView {
  return { id, profileId, url: page.url(), title, status }
}

function tabGone(): EndedError {
  return new EndedError('tab_closed', 'tab_not_found', 'This tab does not exist or was closed. Open a new tab.')
}

function logCloseFailure(error: unknown): void {
  log.warn('a tab was not closed', errorFields(error))
}
