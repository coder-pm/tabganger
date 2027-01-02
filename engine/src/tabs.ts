import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame, JSHandle, Page } from 'patchright'
import type { Action, ActionResult, ActionTools, UploadSummary } from './actions.ts'
import { runActions } from './actions.ts'
import type { ActivityAction, ActivityEntry, CloseReason } from './activity.ts'
import type { ApiErrorCode } from './api/errors.ts'
import { ApiError, codeOf, EndedError, GaveUpError, toApiError } from './api/errors.ts'
import { notAnswered, tabPending } from './approvals.ts'
import { askPage } from './ask-page.ts'
import type { BrowserSession } from './browser/driver.ts'
import { whileNavigating } from './browser/replaced-documents.ts'
import type { Capture, CaptureOptions } from './capture.ts'
import { capturePage } from './capture.ts'
import { isOfService, takesWholePage } from './challenge.ts'
import type { GivenRefs, LinkForm, PageContent } from './content.ts'
import { readContent } from './content.ts'
import { errorFields } from './errors.ts'
import { FirstListener, LIMIT_MS as LISTENER_LIMIT_MS } from './first-listener.ts'
import { watchMoves } from './frame-moves.ts'
import type { FormCall, FormResult } from './form.ts'
import { runForm } from './form.ts'
import { takeGuardsOut } from './guard.ts'
import { keepDrawing } from './hand.ts'
import type { PassChallenge, Visitor } from './handoff.ts'
import { Handoffs } from './handoff.ts'
import type { Happened } from './happenings.ts'
import { Happenings } from './happenings.ts'
import { randomId } from './ids.ts'
import type { Later, Step } from './jobs.ts'
import { FIXED_DEADLINE, Job, JobQueue, Line, unlessAborted } from './jobs.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { Pointer } from './pointer.ts'
import { countsAsSent, Presses } from './presses.ts'
import type { AttentionEntry } from './protocol.ts'
import { restore } from './restore.ts'
import { Sending } from './sending.ts'
import type { SubmitSummary } from './submit-summary.ts'
import { Submits } from './submits.ts'
import { within } from './time.ts'
import { UploadCopies } from './upload.ts'
import { loggedAddress, sentToSignIn } from './urls.ts'

const READ_LIMIT_MS = 1_000
const STOP_LOADING_LIMIT_MS = 1_000
const ERROR_PAGE_LIMIT_MS = 1_000
const CLOSED_SIGN_MS = 250
/** What an action may still need to end after the time it waits for its element. */
const LEFTOVER_MS = 1_000
const HANDLES_LIMIT_MS = 1_000
/** An error that waits for the page leaves this much of the time of the call, for the end of the call and its answer. */
const ANSWER_MS = 100

/** After these the tab stays open: the user has to do something there, or it has another page to look at. */
const KEEPS_TAB = new Set<ApiErrorCode>(['login_required', 'challenge_required', 'page_changed'])

const PAGE_FACTS = `({
  title: Reflect.get(Document.prototype, 'title', document),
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
  challengeMs: number
}

/** Tells about a call from outside of it. */
export interface CallRecord {
  /** Whether a form may have gone out that the user has allowed, as known now. */
  sentForm: () => boolean
  /** Whether the call may have made the page send data in another way, as known now. */
  mayHaveSent: () => boolean
  /** What the page did after the last action that finished, as known now. For a call that is over. */
  happened: () => Happened<TabView> | undefined
}

/** How long a call may take and how long it waits for the user to solve a challenge. */
export type Times = Pick<Visit, 'timeoutMs' | 'challengeMs'>

/** The same for a call that can ask the user something. */
export interface WorkTimes extends Times {
  /** The time for all questions of the call together. Without it each question has the time of the limits. */
  approvalMs?: number | undefined
}

export interface ActionsAnswer {
  results: Array<ActionResult<TabView>>
  url: string
  title: string
  /** The tab was on its way to another page at the end. The address and the title are those of the page before. */
  arriving?: true
}

export type FormAnswer = FormResult<TabView> & Omit<ActionsAnswer, 'results'>

/** A question about a tab for the user. */
export type TabQuestion = {
  tabId: string
  profileId: string
  /** The address of the page without its query. */
  url: string
  /** The same as it is, for the activity log. */
  pageUrl: string
} & ({ kind: 'upload'; summary: UploadSummary } | { kind: 'submit'; summary: SubmitSummary })

type AskedQuestion = Pick<TabQuestion, 'kind' | 'summary' | 'url'>

/** What becomes of a capture in the end. The line in the activity log waits for that. */
export interface Keeper<T> {
  /** Whether a copy is saved. */
  saves: boolean
  /** Runs before the work. Rejects when the capture could not be kept. */
  check: () => Promise<void>
  /** Runs when the call is done with the tab. Closes the capture when it fails. */
  keep: (capture: Capture, profileId: string) => Promise<T>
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
  readonly pointer: Pointer
  readonly jobs: JobQueue
  /** Opened for a call that takes one capture and closes it again. */
  readonly isForCapture: boolean
  /** Set while a list of actions runs. */
  happenings: Happenings<Tab> | null
  /** What guards the forms of this tab: a call on it, or one on the tab that has opened it. */
  submits: Submits | null
  /** A page of it can still have the guard of a call that is over. */
  wasGuarded: boolean
  /** Puts the listener for the reading of a form into new pages. Null in a profile that does not ask. */
  first: FirstListener | null
  /** Settles when the user has answered the open question of a call on this tab or about its page. Never rejects. */
  asking: Promise<unknown> | null
  /** Calls that run or wait. The tab is not idle while there is one. */
  calls: number
  idle: NodeJS.Timeout | undefined
  title: string
  status: number | null
  /** The ids of the copies of the files that were uploaded here. */
  uploads: string[]
  /** How often the browser has shown its own error page in this tab. */
  errorPages: number
  /** The refs of the last content that was read. */
  given: GivenRefs
  /** What the user has answered about presses here. */
  readonly presses: Presses
}

interface Options {
  limits: Limits
  /** No file in here is uploaded. */
  dataDir: string
  /** For captures on their way to the client. */
  tmpDir: string
  /** For the copies of uploaded files. */
  uploadsDir: string
  /**
   * Opens an empty tab. Starts the profile's browser first if it does not run. Starts nothing more
   * once the signal has fired.
   */
  openPage: (profileId: string, signal: AbortSignal) => Promise<OpenPage>
  /** The setting of the profile as it is now. */
  asksBeforeSubmit: (profileId: string) => boolean
  /** Resolves when the user allows it. The signal withdraws the question. Without a time it has the one of the limits. */
  askUser: (question: TabQuestion, signal: AbortSignal, timeoutMs?: number) => Promise<void>
  /** Called after `attention` has changed. */
  changed: () => void
  /** For the activity log. */
  note: (entry: Omit<ActivityEntry, 'profile'>) => void
  /** The time of day. */
  now?: (() => number) | undefined
}

/** The tabs of agents. Tabs the user opened are not in here. */
export class Tabs {
  readonly #limits: Limits
  readonly #dataDir: string
  readonly #tmpDir: string
  readonly #openPage: Options['openPage']
  readonly #asksBeforeSubmit: Options['asksBeforeSubmit']
  readonly #askUser: Options['askUser']
  readonly #note: Options['note']
  readonly #now: () => number
  readonly #handoffs: Handoffs<Tab>
  readonly #captures: Line
  readonly #copies: UploadCopies
  readonly #tabs = new Map<string, Tab>()
  /** Pages of tabs that the engine has closed. */
  readonly #closedPages = new WeakSet<Page>()
  /** Profile ids, one entry for each tab that is on its way. */
  #opening: string[] = []
  /** For each profile with a command that waits: the wait of the last change of its setting. */
  readonly #listenerWaits = new Map<string, Promise<void>>()
  /** For each profile with a command that waits: what all its commands wait for. */
  readonly #listenerAnswers = new Map<string, Promise<void>>()

  constructor({ limits, dataDir, tmpDir, uploadsDir, openPage, asksBeforeSubmit, askUser, changed, note, now = Date.now }: Options) {
    this.#limits = limits
    this.#dataDir = dataDir
    this.#tmpDir = tmpDir
    this.#openPage = openPage
    this.#asksBeforeSubmit = asksBeforeSubmit
    this.#askUser = askUser
    this.#note = note
    this.#now = now
    this.#handoffs = new Handoffs({
      limits,
      changed,
      note: (tab, action, challenge) => this.#noteTab(tab, action, undefined, { challenge }),
      gaveUp: (tab) => {
        log.info('nobody has solved the challenge in a tab', { profileId: tab.profileId })
        // A call that still runs there has found something else to do.
        if (tab.isForCapture && tab.calls === 0) void this.#closeQuietly(tab, 'challenge')
      },
    })
    this.#captures = new Line(limits.capturesAtOnce)
    this.#copies = new UploadCopies(uploadsDir)
  }

  get count(): number {
    return this.#tabs.size
  }

  /** The tabs in which the user has to solve a challenge. */
  get attention(): AttentionEntry[] {
    return this.#handoffs.entries
  }

  /** Ends every watch for the end of a challenge. The tabs go with their browsers. */
  stop(): void {
    this.#handoffs.stop()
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
    const { tab } = await this.#openAnd('tab.open', profileId, visit, caller, () => Promise.resolve())
    this.#noteTab(tab, 'tab.open')
    return view(tab)
  }

  /** Takes the capture in a tab of its own, which is closed again unless an error needs it. */
  async captureUrl<T>(
    profileId: string,
    visit: Visit,
    options: CaptureOptions,
    caller: AbortSignal,
    { saves, check, keep }: Keeper<T>,
  ): Promise<T> {
    await check().catch((error: unknown) => {
      this.#note({ profileId, action: 'capture', outcome: codeOf(error) })
      throw error
    })
    const { tab, result: capture } = await this.#openAnd('capture', profileId, visit, caller, (tab, step, pass) => this.#capture(tab, step, options, pass))
    const finish = (): Promise<T> => this.#noted(tab, 'capture', () => keep(capture, profileId))
    const kept = saves ? null : await finish()
    await this.#closeQuietly(tab, 'capture')
    // Last, so that a client that has left by now gets no copy.
    return kept ?? finish()
  }

  /**
   * Opens a tab and does the work there in one job. The tab stays open when all went well. Then the caller
   * writes the line for the activity log.
   */
  async #openAnd<T>(
    action: 'tab.open' | 'capture',
    profileId: string,
    visit: Visit,
    caller: AbortSignal,
    work: (tab: Tab, step: Step, passChallenge: PassChallenge) => Promise<T>,
  ): Promise<{ tab: Tab; result: T }> {
    const job = new Job(caller, visit.timeoutMs)
    try {
      const tab = await this.#newTab(profileId, job, action === 'capture').catch((error: unknown) => {
        this.#note({ profileId, action, outcome: codeOf(error) })
        throw error
      })
      try {
        const result = await this.#run(tab, job, async (step) => {
          const passChallenge = this.#passer(tab, step, job, visit.challengeMs)
          this.#listenFirst(tab)
          // Before the first page, so that its scripts come after the listener. When the setting changes during the wait,
          // the tab has another listener after it.
          for (let first: FirstListener | null = null; tab.first !== first; ) {
            first = tab.first
            await step(() => first?.ready() ?? Promise.resolve())
          }
          await this.#visit(tab, job, step, visit, passChallenge)
          return work(tab, step, passChallenge)
        })
        return { tab, result }
      } catch (error) {
        this.#noteTab(tab, action, error)
        if (error instanceof ApiError && KEEPS_TAB.has(error.code)) throw error.with({ tabId: tab.id })
        // The user may still solve the challenge after the client has gone.
        if (!this.#handoffs.has(tab.id)) await this.#closeQuietly(tab, 'error')
        throw error
      }
    } finally {
      job.end()
    }
  }

  navigate(tabId: string, visit: Visit, caller: AbortSignal): Promise<TabView> {
    return this.#onTab('navigate', tabId, visit.timeoutMs, caller, async (tab, step, job) => {
      await this.#visit(tab, job, step, visit, this.#passer(tab, step, job, visit.challengeMs))
      return view(tab)
    })
  }

  async capture<T>(
    tabId: string,
    options: CaptureOptions,
    { timeoutMs, challengeMs }: Times,
    caller: AbortSignal,
    { check, keep }: Keeper<T>,
  ): Promise<T> {
    const tab = this.#get(tabId)
    return this.#noted(tab, 'capture', async () => {
      await check()
      const capture = await this.#onTab(null, tabId, timeoutMs, caller, async (tab, step, job) => {
        const passChallenge = this.#passer(tab, step, job, challengeMs)
        await passChallenge()
        return this.#capture(tab, step, options, passChallenge)
      })
      return keep(capture, tab.profileId)
    })
  }

  content(tabId: string, challengeMs: number, links: LinkForm, caller: AbortSignal): Promise<PageContent> {
    return this.#onTab('content', tabId, this.#limits.actionMs, caller, (tab, step, job, signal) =>
      this.#cleanEnd(tab, step, signal, async (step) => {
        await this.#passer(tab, step, job, challengeMs)()
        try {
          const { content, given } = await readContent(tab.page, step, this.#limits, links)
          tab.given = given
          return content
        } catch (error) {
          if (error instanceof ApiError) throw error
          // A tab that is being closed looks the same for a moment.
          await step(() => sleep(CLOSED_SIGN_MS))
          log.error('a page could not be read', errorFields(error))
          throw new ApiError('internal', 'The page could not be read. It may have changed at that moment. Try again.')
        }
      }),
      FIXED_DEADLINE,
    )
  }

  /** Checked with checkActions. */
  act(tabId: string, actions: Action[], times: WorkTimes, caller: AbortSignal, record: CallRecord): Promise<ActionsAnswer> {
    return this.#work(`action.${actions[0]?.type ?? 'wait'}`, tabId, times, caller, record, async (tab, tools) => {
      const { step } = tools
      try {
        const results = await runActions(actions, tools)
        // A page that is on its way to the next one does not answer.
        if (!tools.happenings.leaving) await this.#look(tab, step)
        return { results: await this.#viewResults(results, step), url: tab.page.url(), title: tab.title, ...arriving(tools) }
      } catch (error) {
        if (!(error instanceof ApiError) || !error.details.results) throw error
        const results = error.details.results as Array<ActionResult<Tab>>
        // Not as a step: the call may have ended.
        throw error.with({ results: await this.#viewResults(results, (work) => work()) })
      }
    })
  }

  /** Checked with checkForm. */
  form(tabId: string, call: FormCall, times: WorkTimes, caller: AbortSignal, record: CallRecord): Promise<FormAnswer> {
    return this.#work('form.fill', tabId, times, caller, record, async (tab, tools) => {
      const { step } = tools
      const result = await runForm(call, tools)
      if (!tools.happenings.leaving) await this.#look(tab, step)
      const [shown = { submitted: result.submitted }] = await this.#viewResults([result], step)
      const { submitted, ...happened } = shown
      return { submitted, url: tab.page.url(), title: tab.title, ...arriving(tools), ...happened }
    })
  }

  /**
   * Runs a call that uses the mouse and the keyboard of the tab. The work writes its own lines into the
   * activity log. A call that fails before the first of them gets one for the first action.
   */
  async #work<T>(
    first: ActivityAction,
    tabId: string,
    { timeoutMs, challengeMs, approvalMs }: WorkTimes,
    caller: AbortSignal,
    record: CallRecord,
    work: (tab: Tab, tools: ActionTools<Tab>) => Promise<T>,
  ): Promise<T> {
    const tab = this.#get(tabId)
    let hasLine = false
    const running = this.#onTab(null, tabId, timeoutMs, caller, async (tab, step, job, signal, later) => {
      const { page } = tab
      const patience = { leftMs: challengeMs }
      const forAnswers = approvalMs === undefined ? null : { leftMs: approvalMs }
      // Two guards would each stop what the other lets through.
      await tab.submits?.letGo(page)
      const sending = new Sending(this.#limits.sendMs)
      record.mayHaveSent = () => sending.mayHaveSent
      const happenings = new Happenings<Tab>(page, () => tab.session.isOpening(page), (request) => {
        if (countsAsSent(page.url(), request.url(), request.method(), request.resourceType())) tab.presses.noteSent()
        sending.requested(page, request)
      })
      tab.happenings = happenings
      let rest: Happened<Tab> | null = null
      // Taken once. The error of the call and the one that is answered in its place can both ask.
      const left = (): Happened<Tab> => (rest ??= happenings.take())
      record.happened = () => this.#viewLeft(left())
      // With a listener no window of the system opens. The page gets no file.
      page.on('filechooser', leaveEmpty)
      const handles: JSHandle[] = []
      const end = async (): Promise<void> => {
        sending.stop()
        await tab.submits?.end()
        for (const other of this.#of(tab.profileId)) if (other !== tab && other.submits === tab.submits) other.submits = null
        tab.submits = null
        tab.happenings = null
        happenings.stop()
        await within(Promise.allSettled(handles.map((handle) => handle.dispose())), HANDLES_LIMIT_MS)
      }
      try {
        const answer = await this.#cleanEnd(tab, step, signal, (step) => {
          const ask = (question: AskedQuestion, about = page, end = signal, leftMs?: number): Promise<void> => this.#ask(tab, about, question, step, end, forAnswers, leftMs)
          const submits = new Submits({
            page,
            asks: this.#asksBeforeSubmit(tab.profileId),
            hasWindow: tab.session.hasWindow,
            step,
            job,
            submitMs: this.#limits.submitMs,
            stayMs: this.#limits.stayMs,
            leaseMs: this.#limits.guardLeaseMs,
            presses: tab.presses,
            sending,
            ask: (summary, url, about, end, leftMs) => ask({ kind: 'submit', summary, url }, about, AbortSignal.any([signal, end]), leftMs),
            answerMs: forAnswers ? null : this.#limits.approvalMs,
            waitMs: () => (forAnswers?.leftMs ?? this.#limits.approvalMs) + this.#limits.challengeGraceMs + patience.leftMs,
            isLeaving: () => happenings.leaving,
            loadedAt: () => happenings.loadedAt,
            stoppedAt: () => happenings.stoppedAt,
            passChallenge: (about) => this.#passIn(about, tab, visitor),
          })
          const visitor: Visitor = {
            step,
            job,
            patience,
            shown: (challenge, isStill) => submits.handOver(challenge !== null && takesWholePage(challenge), settle, isStill),
            askedMs: () => submits.askedMs,
            handed: () => submits.handed(),
          }
          record.sentForm = () => submits.sentForm
          const settle = async (): Promise<void> => {
            await happenings.settle(step, this.#limits)
          }
          tab.submits = submits
          tab.wasGuarded = true
          return this.#awake(tab, step, () => happenings.leaving, () =>
            work(tab, {
              pointer: tab.pointer,
              step,
              job,
              limits: this.#limits,
              happenings,
              submits,
              given: tab.given,
              dataDir: this.#dataDir,
              copies: {
                add: async (file) => {
                  const id = await this.#copies.add()
                  tab.uploads.push(id)
                  return this.#copies.path(id, file)
                },
                drop: async () => {
                  const id = tab.uploads.pop()
                  if (id !== undefined) await this.#copies.remove(id)
                },
              },
              keep: (handle) => {
                handles.push(handle)
                return handle
              },
              askUpload: (summary, url) => ask({ kind: 'upload', summary, url }),
              passChallenge: this.#handoffs.passer(tab, visitor),
              note: (action, error) => {
                hasLine = true
                this.#noteTab(tab, action, error)
              },
            }),
          )
        })
        // A page that comes now can still send a form. The next call on the tab waits for the guard. The caller has its
        // answer already and nothing in it would change.
        if (tab.submits?.stays) later(end())
        else await end()
        return answer
      } catch (cause) {
        const hasSent = Boolean(await tab.submits?.hasSent())
        const error = hasSent ? toApiError(cause).afterSubmit() : cause
        // Not as a step: when the call has ended, that would fail at once with another error.
        if (!hasSent) await sleep(sending.waitMs(job.remainingMs - ANSWER_MS))
        // What is left of the call can still press the button, so the guard stays until the tab is gone.
        if (isDeadline(error) && signal.aborted) await this.#closeQuietly(tab, 'error')
        // The page can still send a form because of the last input, and so can one that comes now. The guard waits for
        // that, the caller does not.
        if (tab.submits?.lingerMs || tab.submits?.stays) later(end())
        else await end()
        // Last, so that a tab that has come until now is named too and a request that was made until now counts.
        const { openedTabs = [] } = left()
        // Not as a step: the call may have ended.
        await Promise.all(openedTabs.map((opened) => this.#look(opened, (work) => work())))
        const happened = this.#viewLeft(left())
        const known = !hasSent && sending.mayHaveSent ? toApiError(error).afterMaybeSending() : error
        throw happened ? toApiError(known).with({ happened }) : known
      } finally {
        page.off('filechooser', leaveEmpty)
      }
    })
    return running.catch((error: unknown) => {
      if (!hasLine) this.#noteTab(tab, first, error)
      throw error
    })
  }

  /** For a page of a call: that of its own tab or of one that the call has opened. */
  async #passIn(page: Page, own: Tab, visitor: Visitor): Promise<boolean> {
    const tab = [...this.#tabs.values()].find((one) => one.page === page)
    if (!tab) return false
    try {
      return await this.#handoffs.pass(tab, visitor)
    } catch (error) {
      if (tab === own || !(error instanceof ApiError) || error.code !== 'challenge_required') throw error
      if (!tab.session.hasWindow) {
        throw new ApiError(
          'challenge_required',
          'A tab that this page has opened shows a check that only a person can pass and this profile runs without a window. Ask the user to open the profile in a window, to pass the check on this site there and to close the profile again. Then open the page again. The tabs are closed when the window opens.',
          { headless: true },
        )
      }
      throw new ApiError(
        'challenge_required',
        'A tab that this page has opened shows a check that only a person can pass. Ask the user to solve it in the browser window, then read the content before you go on.',
      )
    }
  }

  #passer(tab: Tab, step: Step, job: Job, challengeMs: number): PassChallenge {
    return this.#handoffs.passer(tab, { step, job, patience: { leftMs: challengeMs } })
  }

  /**
   * `about` is the page of the question. Its tab can be one that the call on this tab has opened.
   * `time` is what the call has left for all of its questions, if it has named a time for them. If not, `leftMs` is
   * the time for this one when it is less than that of the limits.
   */
  async #ask(tab: Tab, about: Page, question: AskedQuestion, step: Step, signal: AbortSignal, time: { leftMs: number } | null, leftMs?: number): Promise<void> {
    if (time && time.leftMs <= 0) throw notAnswered()
    const { id: tabId, profileId } = tab
    const [asked, askedAt] = [performance.now(), this.#now()]
    const answer = this.#askUser({ tabId, profileId, pageUrl: about.url(), ...question } as TabQuestion, signal, time?.leftMs ?? leftMs)
    const tabs = this.#of(profileId).filter((one) => one === tab || one.page === about)
    const asking = answer.catch(() => {})
    for (const one of tabs) one.asking = asking
    try {
      await step(() => answer)
    } finally {
      // The end of a question goes by the time of day, which goes on while the computer sleeps. The other
      // clock can stand still then, but nobody can set it back.
      if (time) time.leftMs = Math.max(0, time.leftMs - Math.max(performance.now() - asked, this.#now() - askedAt))
      for (const one of tabs) if (one.asking === asking) one.asking = null
    }
  }

  /** Keeps the tab drawing while the work goes on. */
  async #awake<T>({ page }: Tab, step: Step, isLeaving: () => boolean, work: () => Promise<T>): Promise<T> {
    const awake = keepDrawing(page)
    try {
      await step(() => awake)
      return await work()
    } finally {
      // Also when the call ended before the recording had started.
      const asleep = awake.then((letSleep) => letSleep())
      if (isLeaving()) {
        // Such a page answers only when the next one is there, so the recording ends by itself after the call.
        asleep.catch((error: unknown) => {
          if (!page.isClosed()) log.warn('a page was not restored', errorFields(error))
        })
      } else {
        await restore(page, asleep)
      }
    }
  }

  /** Puts the tabs in the results into the form an agent gets. */
  #viewResults<R extends object>(results: Array<R & Happened<Tab>>, step: Step): Promise<Array<Omit<R, 'openedTabs'> & Happened<TabView>>> {
    return Promise.all(
      results.map(async ({ openedTabs, ...result }) => {
        if (!openedTabs) return result
        const open = openedTabs.filter(({ id }) => this.#tabs.has(id))
        await Promise.all(open.map((tab) => this.#look(tab, step)))
        return { ...result, openedTabs: open.map(view) }
      }),
    )
  }

  /** The same for what is left when a call fails. Undefined when there is nothing to tell. */
  #viewLeft({ openedTabs = [], ...others }: Happened<Tab>): Happened<TabView> | undefined {
    const open = openedTabs.filter(({ id }) => this.#tabs.has(id)).map(view)
    const happened = { ...others, ...(open.length > 0 ? { openedTabs: open } : {}) }
    return Object.keys(happened).length > 0 ? happened : undefined
  }

  /** Reads title and status if the page answers soon. Else what was last known has to do. */
  async #look(tab: Tab, step: Step): Promise<void> {
    await step(() => within(readPage(tab), READ_LIMIT_MS).catch(() => false))
  }

  /**
   * When a call ends early, waits for the piece of work that is still under way, so that the next
   * call does not start beside it. Closes the tab if it does not end.
   */
  async #cleanEnd<T>(tab: Tab, step: Step, signal: AbortSignal, work: (step: Step) => Promise<T>): Promise<T> {
    let last: Promise<unknown> = Promise.resolve()
    try {
      return await work((start) =>
        step(() => {
          const running = start()
          last = running
          return running
        }),
      )
    } catch (error) {
      const over = !signal.aborted || isDeadline(error) || tab.page.isClosed()
      const ended = last.catch(() => {})
      if (over || (await within(ended, this.#limits.readyMs + LEFTOVER_MS))) throw error
      await this.#closeQuietly(tab, 'error')
      throw toApiError(error).afterClose()
    }
  }

  /** With an action the call gets one line in the activity log. The text is for a call that takes no `timeoutMs`. */
  async #onTab<T>(
    action: ActivityAction | null,
    tabId: string,
    timeoutMs: number,
    caller: AbortSignal,
    work: (tab: Tab, step: Step, job: Job, signal: AbortSignal, later: Later) => Promise<T>,
    deadlineText?: string,
  ): Promise<T> {
    const tab = this.#get(tabId)
    const job = new Job(caller, timeoutMs, deadlineText)
    try {
      // A question whose client has just gone away is over in a moment.
      if (tab.asking && !(await within(tab.asking, this.#limits.pendingMs))) throw tabPending()
      const result = await this.#run(tab, job, (step, signal, later) => work(tab, step, job, signal, later))
      if (action) this.#noteTab(tab, action)
      return result
    } catch (error) {
      if (action) this.#noteTab(tab, action, error)
      const known = toApiError(error)
      throw this.#tabs.has(tabId) ? known.with({ tabId }) : known
    } finally {
      job.end()
    }
  }

  async close(tabId: string): Promise<void> {
    await this.#close(this.#get(tabId))
  }

  /**
   * Takes in a tab that a page in an agent's tab has opened, also when that tab has closed itself
   * since. Sign-ins do that. Closes it when the engine has closed the opener or the profile is full.
   */
  adopt(profileId: string, popup: OpenPage, opener: Page | null): void {
    if (popup.page.isClosed()) return log.debug('a tab opened by a page was closed before an agent got it', { profileId })
    const { page, session } = popup
    const openerClosed = opener !== null && this.#closedPages.has(opener)
    if (!openerClosed && !this.#isFull(profileId)) {
      const tab = this.#add(profileId, popup)
      this.#watchIdle(tab)
      this.#listenFirst(tab)
      for (const other of this.#tabs.values()) {
        if (other.page !== opener) continue
        other.happenings?.opened(tab)
        other.submits?.adopt(tab.page)
        tab.submits = other.submits
        tab.wasGuarded = other.submits !== null
      }
      return
    }
    const reason = openerClosed ? 'opener_closed' : 'too_many_tabs'
    log.warn('a tab opened by a page was closed', { profileId, reason })
    const note = (error?: unknown): void =>
      this.#note({ profileId, action: 'tab.close', url: addressOf(page), outcome: error === undefined ? 'ok' : codeOf(error), reason })
    session.closeTab(page).then(
      () => note(),
      (error: unknown) => {
        logCloseFailure(error)
        note(error)
      },
    )
  }

  /**
   * Called after the setting of the profile has changed. It counts for the next page of each open tab. Resolves when
   * the browser has the listener of every tab of the profile, so a page that such a tab loads after the answer to the
   * command comes after the listener. The caller has to answer without another wait.
   *
   * Each change starts a wait of its own with a limit of its own. The wait reads the tabs anew after each step, so a tab
   * that comes meanwhile is waited for too, and so is a listener that a later change has brought. It ends at the latest
   * one limit after its change, so neither a tab that does not answer nor a page that opens one tab after the other
   * holds it for longer. A command is answered when the wait of the last change of its profile has ended. The commands
   * that wait at one time share one answer, so they are answered in the order in which they came. Every answer comes at
   * the latest one limit after the last command for that profile, and a command that comes again gets a whole limit.
   * The next page of a tab that is still open at the limit can come before the listener. The engine asks the browser
   * for the listener when a tab is added, but the browser takes it only when the page of the tab answers. For a tab
   * that is on its way to a page that is when the page is there. A listener that has ended is not waited for, so nothing
   * holds the answer when the profile does not ask any more.
   */
  asksChanged(profileId: string): Promise<void> {
    for (const tab of this.#of(profileId)) this.#listenFirst(tab)
    this.#listenerWaits.set(profileId, this.#listeners(profileId))
    // The commands that wait all get the one promise, so they are answered in the order in which they came.
    let answer = this.#listenerAnswers.get(profileId)
    if (!answer) {
      answer = this.#lastListeners(profileId)
      this.#listenerAnswers.set(profileId, answer)
    }
    return answer
  }

  /** Resolves when the wait of the last change of the profile has ended and no later change has come. */
  async #lastListeners(profileId: string): Promise<void> {
    try {
      for (let last: Promise<void> | undefined; last !== this.#listenerWaits.get(profileId); ) {
        last = this.#listenerWaits.get(profileId)
        await last
      }
    } finally {
      // The next change gets a wait and an answer of its own.
      this.#listenerAnswers.delete(profileId)
      this.#listenerWaits.delete(profileId)
    }
  }

  /** The wait of one change. Its limit is its own, so nothing that comes later moves it. Never rejects. */
  async #listeners(profileId: string): Promise<void> {
    // The commands of one write all change the setting before any of them goes on after this line, so none starts a
    // wait for a listener that the same write has ended. The answer does not depend on it: it goes by the wait of the
    // last change.
    await Promise.resolve()
    const waited = new Set<FirstListener>()
    let limit: Promise<false> | null = null
    for (;;) {
      const next = this.#of(profileId).flatMap(({ first }) => (first && !waited.has(first) ? [first] : []))
      if (next.length === 0) return
      for (const first of next) waited.add(first)
      const ready = Promise.all(next.map((first) => first.ready())).then(() => true)
      // Its timer starts after those of the listeners, so a listener that took too long has warned before the answer.
      limit ??= sleep(LISTENER_LIMIT_MS, false as const, { ref: false })
      if (!(await Promise.race([ready, limit]))) return
    }
  }

  /** Forgets the tabs of a profile whose browser is closing or gone, and ends their jobs. Returns how many there were. */
  endProfile(profileId: string, byItself = false): number {
    const tabs = this.#of(profileId)
    for (const tab of tabs) {
      this.#closedPages.add(tab.page)
      this.#forget(tab, byItself ? browserEnded() : tabGone())
      this.#noteTab(tab, 'tab.close', undefined, { reason: 'profile_closed' })
    }
    return tabs.length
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

  async #newTab(profileId: string, job: Job, isForCapture: boolean): Promise<Tab> {
    if (this.#isFull(profileId)) {
      throw new ApiError(
        'too_many_tabs',
        `This profile already has ${this.#limits.tabsPerProfile} open tabs. Close one and try again.`,
      )
    }
    this.#opening.push(profileId)
    const arrived = (): void => void this.#opening.splice(this.#opening.indexOf(profileId), 1)
    const opening = this.#openPage(profileId, job.signal)
    try {
      const opened = await unlessAborted(opening, job.signal)
      if (opened.page.isClosed()) throw tabGone()
      const tab = this.#add(profileId, opened, isForCapture)
      arrived()
      return tab
    } catch (error) {
      // The tab may still come. Nobody waits for it any more, but it counts until it is gone.
      void opening
        .then(({ session, page }) => session.closeTab(page))
        .catch(() => {})
        .finally(arrived)
      throw error
    }
  }

  #add(profileId: string, { session, page }: OpenPage, isForCapture = false): Tab {
    const tab: Tab = {
      id: randomId('t'),
      profileId,
      session,
      page,
      pointer: new Pointer(page),
      jobs: new JobQueue(),
      isForCapture,
      happenings: null,
      submits: null,
      wasGuarded: false,
      first: null,
      asking: null,
      calls: 0,
      idle: undefined,
      title: '',
      status: null,
      errorPages: 0,
      uploads: [],
      given: { refs: new Set(), documentId: null },
      presses: new Presses(this.#limits.denialMs),
    }
    this.#tabs.set(tab.id, tab)
    watchMoves(page, isOfService)
    page.once('close', () => this.#forget(tab, this.#whyClosed(tab)))
    page.once('crash', () => {
      log.warn('a tab crashed and is closed', { profileId })
      void this.#closeQuietly(tab, 'error')
    })
    page.on('framenavigated', (frame) => {
      this.#freePage(tab, frame)
      if (frame === page.mainFrame() && frame.url().startsWith('chrome-error:')) tab.errorPages++
    })
    return tab
  }

  /**
   * Takes the guard of an earlier call out of a page that comes back. The browser keeps pages for the way
   * back as they were, and the guard does not go out by itself when its page is hidden.
   */
  #freePage({ page, submits, wasGuarded }: Tab, frame: Frame): void {
    if (wasGuarded && !submits?.guards(page, frame === page.mainFrame())) takeGuardsOut(frame === page.mainFrame() ? page.frames() : [frame])
  }

  /** Puts the listener into the new pages of the tab from now on, or not any more, as the setting of the profile says. */
  #listenFirst(tab: Tab): void {
    if (!this.#asksBeforeSubmit(tab.profileId)) {
      tab.first?.end()
      tab.first = null
      return
    }
    tab.first ??= new FirstListener(tab.page, () => log.warn('the browser did not take the listener for forms in new pages of a tab, so a page there can come before the engine', { profileId: tab.profileId }))
  }

  /** A tab that closes by itself can be the first news that its browser has ended. */
  async #whyClosed({ session }: Tab): Promise<EndedError> {
    return (await session.endedByItself()) ? browserEnded() : tabGone()
  }

  /** Returns false when the tab was gone already. The tab is gone at once and its calls answer when the reason is there. */
  #forget(tab: Tab, reason: EndedError | Promise<EndedError> = tabGone()): boolean {
    if (!this.#tabs.delete(tab.id)) return false
    clearTimeout(tab.idle)
    tab.first?.end()
    if (reason instanceof EndedError) tab.jobs.close(reason)
    else tab.jobs.closing(reason, tabGone())
    this.#handoffs.forget(tab.id)
    for (const id of tab.uploads.splice(0)) void this.#copies.remove(id)
    return true
  }

  /** The reason is for a tab that the engine closes by itself. */
  async #close(tab: Tab, reason?: CloseReason): Promise<void> {
    if (!this.#forget(tab)) return
    this.#closedPages.add(tab.page)
    try {
      await tab.session.closeTab(tab.page)
    } catch (error) {
      logCloseFailure(error)
      this.#noteTab(tab, 'tab.close', error, { reason })
      throw new ApiError('internal', 'The browser did not close the tab in time. Ask the user to close the profile.')
    }
    this.#noteTab(tab, 'tab.close', undefined, { reason })
  }

  async #closeQuietly(tab: Tab, reason: CloseReason): Promise<void> {
    // The failure is in the log. The caller has an error of its own to report.
    await this.#close(tab, reason).catch(() => {})
  }

  /** Writes a line with the outcome of the work into the activity log. */
  async #noted<T>(tab: Tab, action: ActivityAction, work: () => Promise<T>): Promise<T> {
    try {
      const result = await work()
      this.#noteTab(tab, action)
      return result
    } catch (error) {
      this.#noteTab(tab, action, error)
      throw error
    }
  }

  /** Writes a line for the activity log. Without an error it went well. */
  #noteTab({ id: tabId, profileId, page }: Tab, action: ActivityAction, error?: unknown, extra: Pick<ActivityEntry, 'challenge' | 'reason'> = {}): void {
    this.#note({ profileId, action, url: addressOf(page), tabId, outcome: error === undefined ? 'ok' : codeOf(error), ...extra })
  }

  #watchIdle(tab: Tab): void {
    tab.idle = setTimeout(() => {
      log.info('a tab without calls is closed', { profileId: tab.profileId })
      void this.#closeQuietly(tab, 'idle')
    }, this.#limits.idleTabMs)
  }

  async #run<T>(tab: Tab, job: Job, work: (step: Step, signal: AbortSignal, later: Later) => Promise<T>): Promise<T> {
    clearTimeout(tab.idle)
    tab.calls++
    try {
      return await tab.jobs.run(job, async (step, signal, later) => {
        try {
          return await work(step, signal, later)
        } catch (error) {
          // The next job must not start beside what is left of this one. An action that gave up by
          // itself leaves nothing.
          if (isDeadline(error) && signal.aborted) await this.#closeQuietly(tab, 'error')
          throw error
        }
      })
    } finally {
      tab.calls--
      if (tab.calls === 0 && this.#tabs.has(tab.id)) this.#watchIdle(tab)
    }
  }

  async #visit(tab: Tab, job: Job, step: Step, { url, allowLogin }: Visit, passChallenge: PassChallenge): Promise<void> {
    const stopping = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work()
      } catch (error) {
        // After a timeout the tab is closed. A page that can't be stopped would go on beside the next job.
        if (job.signal.aborted && !isTimeout(error) && !(await stopLoading(tab.page))) await this.#closeQuietly(tab, 'error')
        throw error
      }
    }
    /** Returns true when the page showed a challenge on the way. A page with one may never finish loading. */
    const passedOn = async (loading: Promise<void>, hasArrived: () => boolean): Promise<boolean> => {
      // Nobody waits for it any more once a challenge is found.
      loading.catch(() => {})
      while (!(await stopping(() => within(loading, this.#limits.challengeLookMs)))) {
        // Not stopped when the call ends in there: the user may still solve it.
        if (hasArrived() && (await passChallenge())) return true
      }
      return false
    }
    // Until the new page is there, the tab shows the one before.
    let hasArrived = false
    const arrived = (frame: Frame): void => {
      if (frame === tab.page.mainFrame()) hasArrived = true
    }
    tab.page.on('framenavigated', arrived)
    try {
      // The library knows of this navigation only when its request goes out, so the count begins before the load. It
      // ends when the visit stops waiting for that load: the load ended, the client went away, the time ran out or a
      // challenge ended the call or was passed. A load that nobody waits for any more can stay open for as long as the
      // page loads.
      const first = await whileNavigating(tab.page, () => passedOn(load(tab, step, url), () => hasArrived))
      let isHandedOver = first || (await passChallenge())
      while (isHandedOver) {
        const loading = step(() => tab.page.waitForLoadState('load', { timeout: 0 })).then(() => readSettled(tab, step))
        isHandedOver = await passedOn(loading, () => true)
      }
    } finally {
      tab.page.off('framenavigated', arrived)
    }
    if (!allowLogin && sentToSignIn(url, tab.page.url())) {
      if (!tab.session.hasWindow) {
        throw new ApiError(
          'login_required',
          'The site sent the tab to a page to sign in and this profile runs without a window. Ask the user to open the profile in a window, to sign in on this site there and to close the profile again. Then open the page again. The tab is closed when the window opens. Send "allowLogin": true to get the page as it is.',
          { headless: true },
        )
      }
      throw new ApiError(
        'login_required',
        'The site sent the tab to a page to sign in. Ask the user to sign in there, then repeat the call on this tab. Send "allowLogin": true to get the page as it is.',
      )
    }
  }

  async #capture({ pointer }: Tab, step: Step, options: CaptureOptions, passChallenge: PassChallenge): Promise<Capture> {
    try {
      return await capturePage(pointer, options, { step, limits: this.#limits, tmpDir: this.#tmpDir, line: this.#captures, passChallenge })
    } catch (error) {
      if (error instanceof ApiError) throw error
      log.error('a capture failed', errorFields(error))
      throw new ApiError('internal', 'The page could not be captured. It may have changed at that moment. Try again.')
    }
  }
}

/** For the activity log. The line is worth more than its address. */
function addressOf(page: Page): string | undefined {
  try {
    return loggedAddress(page.url())
  } catch {
    return undefined
  }
}

/** Takes the news that a page wants a file. Nothing is done with it. */
function leaveEmpty(): void {}

function isTimeout(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'timeout'
}

/** Whether the time of the call was up. An action that gave up by itself has the same code. */
function isDeadline(error: unknown): boolean {
  return isTimeout(error) && !(error instanceof GaveUpError)
}

async function load(tab: Tab, step: Step, url: string): Promise<void> {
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
  await readSettled(tab, step)
}

/** Reads title and status of a page that has loaded. */
async function readSettled(tab: Tab, step: Step): Promise<void> {
  try {
    await step(() => readPage(tab))
  } catch (error) {
    if (error instanceof ApiError) throw error
    // The page goes on to another one again and again. What was last known has to do, as in the list.
    // A tab that is being closed looks the same for a moment.
    await step(() => sleep(CLOSED_SIGN_MS))
  }
}

/** The message of the browser library has the URL in it. Only the name of the error may go out. */
function navigationFailure(error: unknown): { name: string | null; message: string } {
  const text = error instanceof Error ? error.message : ''
  if (text.startsWith('page.goto: Download is starting')) {
    return { name: null, message: 'This address is a download. Tabs of the API do not save downloads. Open another address.' }
  }
  const name = /^page\.goto: net::(ERR_[A-Z0-9_]+) at /.exec(text)?.[1] ?? null
  if (name === 'ERR_INVALID_AUTH_CREDENTIALS') {
    return {
      name,
      message: `The site asks for a user name and password in a dialog of the browser, which the API can't fill in. Open another address. The browser reports net::${name}.`,
    }
  }
  const reason = name === null ? '' : ` The browser reports net::${name}.`
  return { name, message: `The page could not be loaded.${reason} Check the address and try again.` }
}

async function untilErrorPage(tab: Tab, before: number): Promise<void> {
  const deadline = Date.now() + ERROR_PAGE_LIMIT_MS
  while (tab.errorPages === before && Date.now() < deadline) await sleep(10)
}

/** Reads what the page is now, wherever the user or the page itself has moved the tab since the last call. */
async function readPage(tab: Tab): Promise<void> {
  const { title, status } = await askPage<{ title: string; status: number | undefined }>(tab.page, PAGE_FACTS)
  tab.title = title
  // The browser's own pages have the status 0.
  tab.status = status || null
}

/** Ends a load that nobody waits for any more. Returns false when the page does not react. */
async function stopLoading(page: Page): Promise<boolean> {
  try {
    const stopped = async (): Promise<void> => {
      const protocol = await page.context().newCDPSession(page)
      await protocol.send('Page.stopLoading')
      await protocol.detach()
    }
    if (await within(stopped(), STOP_LOADING_LIMIT_MS)) return true
    log.warn('a page did not stop loading in time')
  } catch (error) {
    if (!page.isClosed()) log.warn('a page did not stop loading', errorFields(error))
  }
  return false
}

/** For the answer of a call whose tab is on its way right now. */
function arriving({ happenings }: ActionTools<Tab>): Pick<ActionsAnswer, 'arriving'> {
  return happenings.leaving ? { arriving: true } : {}
}

function view({ id, profileId, page, title, status }: Tab): TabView {
  return { id, profileId, url: page.url(), title, status }
}

function tabGone(): EndedError {
  return new EndedError('tab_closed', 'tab_not_found', 'This tab does not exist or was closed. Open a new tab.')
}

function browserEnded(): EndedError {
  return new EndedError('tab_closed', 'browser_ended', 'The browser of this profile ended while this call was open. Its tabs are gone. Open a new tab, which starts the browser again.')
}

function logCloseFailure(error: unknown): void {
  log.warn('a tab was not closed', errorFields(error))
}
