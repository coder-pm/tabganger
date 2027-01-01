import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ActivityEntry } from './activity.ts'
import { ActivityLog } from './activity.ts'
import { ApiError, codeOf, EndedError } from './api/errors.ts'
import type { ApiHost, ApiProfile, ApiStatus, CapturedFile } from './api/routes.ts'
import { ApiServer } from './api/server.ts'
import { Approvals } from './approvals.ts'
import type { ApproveMode } from './args.ts'
import type { BrowserDriver, BrowserSession } from './browser/driver.ts'
import { LaunchError } from './browser/driver.ts'
import type { CaptureOptions } from './capture.ts'
import { captureFolder, isInside, saveCapture } from './capture.ts'
import { checkDataFolder, dataDirUnusable, refuseManagedFolder } from './data-folder.ts'
import { EngineError, errorFields, FatalError } from './errors.ts'
import type { Limits } from './limits.ts'
import { DEFAULT_LIMITS } from './limits.ts'
import { DataLock, readOwnerPid } from './lock.ts'
import { log } from './log.ts'
import type { DataPaths } from './paths.ts'
import { dataPaths } from './paths.ts'
import type { BrowserKind, Profile } from './profiles.ts'
import { profileNotFound, ProfileStore } from './profiles.ts'
import type { BrowserView, Command, EngineMessage, ProfileStatus, ProfileView, StateMessage } from './protocol.ts'
import { PROTOCOL_VERSION } from './protocol.ts'
import type { Keeper, OpenPage, Times, Visit } from './tabs.ts'
import { Tabs } from './tabs.ts'
import { within } from './time.ts'
import { readOrCreateToken } from './token-file.ts'
import { loggedAddress } from './urls.ts'

const LOCK_WAIT_MS = 15_000
const CLOSE_ALL_LIMIT_MS = 5_000
const KILL_WAIT_MS = 1_000
const ENDING_LIMIT_MS = 5_000

export const SHUTTING_DOWN = 'The engine is shutting down. Start it again, then repeat this.'

export const ENGINE_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version

export interface EngineConfig {
  /** Started by the app. Marks the data folder so that standalone mode refuses it. */
  managed: boolean
  dataDir: string
  token: string
  port: number
  captureDir: string
  downloadsDir: string
  defaultProfile: string | null
  /** The name or the id of the default profile, for a caller that does not know the profiles yet. Wins over the id. */
  defaultProfileName?: string
  sandbox: boolean
  approve: ApproveMode
  /** Standalone only. The file may be inside the data folder. */
  tokenFile?: string
  /** What the user can do about a capture folder inside the data folder. */
  captureDirHint?: string
  lockWaitMs?: number
  closeLimitMs?: number
  limits?: Partial<Limits>
  /** The time of day at an answer to a question. */
  now?: () => number
}

export interface EngineOptions {
  config: EngineConfig
  driver: BrowserDriver
  send: (message: EngineMessage) => void
  /** Another engine uses the data folder. The start waits this long for it to end. */
  onLockWait?: ((limitMs: number) => void) | undefined
}

/** What the engine knows about one profile's browser. */
interface Slot {
  readonly profileId: string
  status: Exclude<ProfileStatus, 'deleting'>
  deleting: boolean
  session: BrowserSession | null
  /** Settles when the running launch is over. Never rejects. */
  launching: Promise<void>
  /** Settles when the current browser has ended. */
  ended: Promise<void>
  /** The last queued operation. Never rejects. */
  queue: Promise<void>
}

export function createEngine(options: EngineOptions): Engine {
  return new Engine(options)
}

export class Engine implements ApiHost {
  readonly limits: Limits
  readonly tabs: Tabs
  readonly #config: EngineConfig
  readonly #paths: DataPaths
  readonly #driver: BrowserDriver
  readonly #send: (message: EngineMessage) => void
  readonly #onLockWait: EngineOptions['onLockWait']
  readonly #slots = new Map<string, Slot>()
  readonly #abort = new AbortController()
  /** Deletes that have not settled. A deleted profile leaves the slots before its folder is gone. */
  readonly #deletes = new Set<Promise<void>>()
  readonly #approvals: Approvals
  readonly #activity: ActivityLog
  readonly #api: ApiServer
  #browser: BrowserView = { status: 'missing', progress: null, error: null }
  #lock: DataLock | null = null
  #store: ProfileStore | null = null
  #starting: Promise<void> | null = null
  /** How many `settings.update` commands have come. */
  #updates = 0
  /** The number of the last `settings.update` whose value of the field is in use. One that came before it and ends later leaves the field alone. */
  readonly #turns = { token: 0, port: 0, captureDir: 0, defaultProfile: 0 }
  /** The move to a new port that is under way, with those that wait behind it. */
  #moving: Promise<unknown> = Promise.resolve()
  #installing: Promise<void> | null = null
  #stopped: Promise<boolean> | null = null

  constructor(options: EngineOptions) {
    this.#config = { ...options.config }
    this.#paths = dataPaths(options.config.dataDir)
    this.#driver = options.driver
    this.#send = options.send
    this.#onLockWait = options.onLockWait
    this.limits = { ...DEFAULT_LIMITS, ...options.config.limits }
    this.#activity = new ActivityLog(this.#paths, this.limits.activityMaxBytes)
    this.tabs = new Tabs({
      limits: this.limits,
      dataDir: this.#paths.dataDir,
      tmpDir: this.#paths.tmpDir,
      uploadsDir: this.#paths.uploadsDir,
      openPage: (profileId, signal) => this.#openPage(profileId, signal),
      asksBeforeSubmit: (profileId) => this.#profiles.get(profileId).askBeforeSubmit,
      askUser: ({ summary, ...question }, signal, timeoutMs) => {
        const profileName = this.#profiles.get(question.profileId).name
        return this.#approvals.ask({ ...question, profileName, summary: { ...summary } }, signal, timeoutMs)
      },
      changed: () => this.sendState(),
      note: (entry) => this.#note(entry),
      now: options.config.now,
    })
    this.#approvals = new Approvals({
      mode: options.config.approve,
      timeoutMs: this.limits.approvalMs,
      ...(options.config.now ? { now: options.config.now } : {}),
      send: options.send,
      changed: () => this.sendState(),
      note: (action, { kind, profileId, summary }, { tabId, pageUrl }) => {
        const shown = kind === 'submit' && summary.post === true ? 'post' : kind
        this.#note({ profileId, action, url: pageUrl === undefined ? undefined : loggedAddress(pageUrl), tabId, outcome: 'ok', kind: shown })
      },
    })
    this.#api = new ApiServer({ host: this, token: () => this.#config.token, port: options.config.port, limits: this.limits })
  }

  /**
   * Takes the data folder, loads it and opens the API. Rejects with a FatalError, or with an
   * EngineError when a setting does not fit the data. Sends nothing.
   */
  start(): Promise<void> {
    this.#starting ??= this.#start()
    return this.#starting
  }

  /** Answers the command with exactly one reply. Never rejects. */
  async handle(command: Command): Promise<void> {
    const { id } = command
    try {
      if (command.type === 'shutdown') {
        await this.stop()
      } else if (command.type === 'configure') {
        throw new EngineError('already_configured', 'The engine already has its settings.')
      } else {
        const failure = await this.start().catch((error: unknown) => error)
        if (failure instanceof EngineError) {
          throw new EngineError('not_configured', 'The engine did not accept its settings. Send "configure" again.')
        }
        if (this.#stopping) throw shuttingDown()
        // The start failed. The fatal message ends this command.
        if (!this.#store) return
      }
      this.#send({ type: 'reply', id, ok: true, result: await this.#run(command) })
    } catch (error) {
      const known =
        error instanceof EngineError
          ? error
          : new EngineError('internal', 'Something went wrong in the engine. Its log has the details.')
      if (known !== error) log.error('a command failed', { command: command.type, ...errorFields(error) })
      this.#send({ type: 'reply', id, ok: false, error: { code: known.code, message: known.message } })
    }
  }

  /** Why the port of the API could not be opened. Null when it is open. */
  get listenError(): string | null {
    return this.#api.listenError
  }

  /** Null when there is none. */
  get defaultProfileId(): string | null {
    return this.#config.defaultProfile
  }

  /** The token in use. A start that waited for the data folder has read the file again. */
  get token(): string {
    return this.#config.token
  }

  sendState(): void {
    const state: StateMessage = {
      type: 'state',
      engine: { version: ENGINE_VERSION, protocol: PROTOCOL_VERSION },
      browser: { ...this.#browser },
      api: this.#api.view,
      profiles: this.#views(),
      attention: this.tabs.attention,
      approvals: this.#approvals.requests,
    }
    this.#send(state)
  }

  /**
   * Ends everything once, however often it is called. A browser that does not close in time is
   * killed. Resolves to false when a browser or a delete still goes on after that. The lock is then
   * still held and the caller must end the process with SIGKILL.
   */
  stop(): Promise<boolean> {
    this.#stopped ??= this.#stop()
    return this.#stopped
  }

  /** The last resort for browsers that do not react, also those whose launch has not returned. */
  killBrowsers(): void {
    for (const [profileId, slot] of this.#slots) {
      if (slot.session) slot.session.kill()
      else if (slot.status === 'starting') this.#driver.kill(this.#profiles.folder(profileId), this.#profiles.get(profileId).browser)
    }
  }

  // What agents can do with profiles

  status(): ApiStatus {
    const { status, progress } = this.#browser
    return {
      state: 'running',
      version: ENGINE_VERSION,
      browser: { status, progress },
      profiles: this.listProfiles().length,
      tabs: this.tabs.count,
      attention: this.tabs.attention,
    }
  }

  /** Without the profiles that are being deleted. No other call finds them any more. */
  listProfiles(): ApiProfile[] {
    const kept = this.#profiles.all().filter(({ id }) => !this.#slots.get(id)?.deleting)
    return kept.map((profile) => this.#apiView(profile))
  }

  createProfile(name: string): ApiProfile {
    if (this.#profiles.all().length >= this.limits.profiles) {
      throw new ApiError(
        'too_many_profiles',
        `There are already ${this.limits.profiles} profiles. Use one of them or delete one, then try again.`,
      )
    }
    const profile = this.#create(name)
    this.#note({ profileId: profile.id, action: 'profile.create', outcome: 'ok' })
    return this.#apiView(profile)
  }

  findProfile(idOrName: string): string {
    return this.#slot(this.#profiles.find(idOrName).id).profileId
  }

  defaultProfile(): string {
    const { defaultProfile } = this.#config
    if (defaultProfile === null) {
      throw new ApiError(
        'bad_request',
        'The call names no profile and there is no default profile. Send "profile" or ask the user to set a default.',
      )
    }
    return this.#slot(defaultProfile).profileId
  }

  captureTab(
    tabId: string,
    options: CaptureOptions,
    save: boolean,
    times: Times,
    caller: AbortSignal,
  ): Promise<CapturedFile> {
    return this.tabs.capture(tabId, options, times, caller, this.#keeper(save, caller))
  }

  captureUrl(
    profileId: string,
    visit: Visit,
    options: CaptureOptions,
    save: boolean,
    caller: AbortSignal,
  ): Promise<CapturedFile> {
    return this.tabs.captureUrl(profileId, visit, options, caller, this.#keeper(save, caller))
  }

  renameForAgent(profileId: string, name: string, caller: AbortSignal): Promise<ApiProfile> {
    return this.#noted(profileId, 'profile.rename', async () => {
      const { name: from } = this.#profiles.get(profileId)
      // A name that can't be used is refused before anyone is asked.
      const to = this.#profiles.checkName(name, profileId)
      await this.#approvals.ask(
        { kind: 'profile.rename', profileId, profileName: from, url: null, summary: { from, to } },
        caller,
      )
      return this.#apiView(this.#rename(profileId, to))
    })
  }

  deleteForAgent(profileId: string, caller: AbortSignal): Promise<void> {
    return this.#noted(profileId, 'profile.delete', async () => {
      const { name, createdAt } = this.#profiles.get(profileId)
      await this.#approvals.ask(
        { kind: 'profile.delete', profileId, profileName: name, url: null, summary: { name, createdAt } },
        caller,
      )
      await this.#delete(profileId)
    })
  }

  /** Writes a line with the outcome of the work into the activity log. */
  async #noted<T>(profileId: string, action: ActivityEntry['action'], work: () => Promise<T>): Promise<T> {
    // After a delete nobody knows the name any more.
    const before = this.#nameOf(profileId)
    const note = (outcome: string): void => this.#note({ profileId, action, outcome }, before)
    try {
      const result = await work()
      note('ok')
      return result
    } catch (error) {
      note(codeOf(error))
      throw error
    }
  }

  #note(entry: Omit<ActivityEntry, 'profile'>, before = ''): void {
    this.#activity.add({ ...entry, profile: this.#nameOf(entry.profileId) ?? before })
  }

  #nameOf(profileId: string): string | undefined {
    return this.#store?.all().find(({ id }) => id === profileId)?.name
  }

  get #stopping(): boolean {
    return this.#abort.signal.aborted
  }

  get #profiles(): ProfileStore {
    if (!this.#store) throw new Error('the engine has not started')
    return this.#store
  }

  async #start(): Promise<void> {
    const { signal } = this.#abort
    const paths = this.#paths
    try {
      if (!this.#config.managed) refuseManagedFolder(paths)
      checkDataFolder(paths, this.#config.tokenFile)
      mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })
      chmodSync(paths.dataDir, 0o700)
      const waitMs = this.#config.lockWaitMs ?? LOCK_WAIT_MS
      this.#lock = await DataLock.acquire(paths.lockFile, paths.pidFile, waitMs, signal, () => this.#onLockWait?.(waitMs))
      if (!this.#lock) throw dataDirInUse(paths)
      // Checked again: the app may have taken the folder while this engine waited for the lock.
      if (this.#config.managed) writeFileSync(paths.managedMarker, '', { mode: 0o600 })
      else refuseManagedFolder(paths)
      const { managed, tokenFile } = this.#config
      // The engine that held the folder can have made a new token while this one waited.
      if (!managed && tokenFile !== undefined) this.#config.token = readOrCreateToken(tokenFile)

      const store = await ProfileStore.load(paths)
      rmSync(paths.tmpDir, { recursive: true, force: true })
      mkdirSync(paths.tmpDir, { mode: 0o700 })
      this.#activity.start()
      await this.#checkBrowser()
      signal.throwIfAborted()
      const { defaultProfileName } = this.#config
      if (defaultProfileName !== undefined) this.#config.defaultProfile = idOfDefault(store, defaultProfileName)
      checkDefaultProfile(store, this.#config.defaultProfile)
      await checkCaptureDir(this.#config.captureDir, paths, !this.#config.managed, this.#config.captureDirHint)
      this.#store = store
      await this.#api.listen(this.#config.port)
    } catch (error) {
      if (error instanceof FatalError || error instanceof EngineError || signal.aborted) throw error
      log.error('the start failed', errorFields(error))
      throw dataDirUnusable(paths)
    }
  }

  async #stop(): Promise<boolean> {
    this.#abort.abort(shuttingDown())
    this.tabs.stop()
    this.#api.refuseAll(new EndedError('shutdown', 'shutting_down', SHUTTING_DOWN))
    await this.#starting?.catch(() => {})
    await this.#api.close()
    await this.#installing
    const slots = [...this.#slots.values()]
    const done = Promise.all([
      ...slots.map((slot) => this.#closeBrowser(slot).then(() => slot.queue)),
      Promise.allSettled(this.#deletes),
    ])
    let clean = await within(done, this.#config.closeLimitMs ?? CLOSE_ALL_LIMIT_MS)
    if (!clean) {
      log.warn('a browser or a delete did not end in time')
      this.killBrowsers()
      clean = await within(done, KILL_WAIT_MS)
    }
    if (this.#lock) this.#removeUploads()
    await this.#activity.stop()
    // If something still uses the folder, the lock stays until the process is gone.
    if (clean) this.#lock?.release()
    return clean
  }

  #removeUploads(): void {
    try {
      rmSync(this.#paths.uploadsDir, { recursive: true, force: true })
    } catch (error) {
      log.warn('the copies of uploaded files were not removed', errorFields(error))
    }
  }

  /**
   * No command waits for another one: a folder that does not answer holds up only its own command. A command that
   * has only a token or a default profile is carried out before this function waits for anything, so a new token ends
   * the calls before anything else goes on. With a folder or a port it changes nothing until both are accepted.
   */
  async #update({ token, port, captureDir, defaultProfile }: Extract<Command, { type: 'settings.update' }>): Promise<{ replaced?: string[] }> {
    const turn = ++this.#updates
    const replaced: string[] = []
    // Before any other field, so that a refused command changes nothing.
    checkDefaultProfile(this.#profiles, defaultProfile ?? null)
    if (captureDir !== undefined) await checkCaptureDir(captureDir, this.#paths)
    if (port !== undefined) {
      const failure = await this.#move(port, turn)
      if (failure !== null) {
        this.sendState()
        throw portInUse(port, failure, this.#api.view)
      }
    }
    if (token !== undefined) {
      if (!this.#isLast('token', turn)) replaced.push('token')
      else if (token !== this.#config.token) {
        this.#config.token = token
        this.#api.endCalls(new EndedError('token_changed', 'unauthorized', 'The API token was changed during this call. Use the new one.'))
      }
    }
    // A move that waited behind the one of a later command did nothing.
    if (port !== undefined && this.#turns.port > turn) replaced.push('port')
    if (captureDir !== undefined) {
      if (this.#isLast('captureDir', turn)) this.#config.captureDir = captureDir
      else replaced.push('captureDir')
    }
    if (defaultProfile !== undefined) {
      if (this.#isLast('defaultProfile', turn)) {
        // The profile can have been deleted while the folder was checked or the port was opened.
        this.#config.defaultProfile = defaultProfile !== null && hasProfile(this.#profiles, defaultProfile) ? defaultProfile : null
      } else replaced.push('defaultProfile')
    }
    this.sendState()
    // The sender must not keep a value that the engine does not use.
    return replaced.length > 0 ? { replaced } : {}
  }

  /** Whether no later `settings.update` has set the field. Notes that this one sets it now. */
  #isLast(field: 'token' | 'captureDir' | 'defaultProfile', turn: number): boolean {
    if (this.#turns[field] > turn) return false
    this.#turns[field] = turn
    return true
  }

  /** Opens the port when its turn has come. Resolves like the listen of the API. */
  #move(port: number, turn: number): Promise<string | null> {
    const moved = this.#moving.then(async () => {
      // A command that came later has moved the API already. Its port stays.
      if (this.#turns.port > turn) return null
      const failure = await this.#api.listen(port)
      if (failure === null) this.#turns.port = turn
      return failure
    })
    this.#moving = moved
    return moved
  }

  async #run(command: Command): Promise<Record<string, unknown>> {
    switch (command.type) {
      case 'profiles.list':
        return { profiles: this.#views() }
      case 'profiles.create':
        return { profile: this.#view(this.#create(command.name, command.browser)) }
      case 'profiles.rename':
        return { profile: this.#view(this.#rename(command.profileId, command.name)) }
      case 'profiles.update': {
        this.#slot(command.profileId)
        const { profileId, askBeforeSubmit, headless } = command
        let changing: Promise<void> | null = null
        if (askBeforeSubmit !== undefined) {
          this.#profiles.setAskBeforeSubmit(profileId, askBeforeSubmit)
          changing = this.tabs.asksChanged(profileId)
        }
        // Before the wait, so that a command that comes during it is not undone.
        if (headless !== undefined) this.#profiles.setHeadless(profileId, headless)
        // Only a change of the question waits. Another command for the profile that comes meanwhile is answered at
        // once, and its reply shows the setting as it is stored, so before the listeners are there.
        await changing
        this.sendState()
        return { profile: this.#view(this.#profiles.get(profileId)) }
      }
      case 'profiles.delete':
        await this.#delete(command.profileId)
        return {}
      case 'profile.open':
        this.#slot(command.profileId)
        return { closedTabs: await this.#noted(command.profileId, 'browser.open', () => this.#open(command.profileId)) }
      case 'profile.close': {
        const slot = this.#slot(command.profileId)
        // At once. A long job must not hold up the user.
        this.tabs.endProfile(slot.profileId)
        await this.#enqueue(slot, () => this.#closeBrowser(slot))
        return {}
      }
      case 'browser.install':
        this.#install()
        return {}
      case 'settings.update':
        return this.#update(command)
      case 'approval.resolve':
        this.#approvals.resolve(command.requestId, command.allow)
        return {}
      case 'configure':
      case 'shutdown':
        return {}
    }
  }

  #keeper(save: boolean, caller: AbortSignal): Keeper<CapturedFile> {
    let folder: string | null = null
    return {
      saves: save,
      check: async () => {
        if (save) folder = await captureFolder(this.#config.captureDir, this.#paths.dataDir)
      },
      keep: async (capture, profileId) => {
        try {
          return { ...capture, savedAs: folder === null ? null : await saveCapture(capture, folder, profileId, caller) }
        } catch (error) {
          await capture.file.close()
          throw error
        }
      },
    }
  }

  // Profiles and their browsers

  #views(): ProfileView[] {
    return this.#profiles.all().map((profile) => this.#view(profile))
  }

  #view(profile: Profile): ProfileView {
    const slot = this.#slots.get(profile.id)
    return {
      id: profile.id,
      name: profile.name,
      askBeforeSubmit: profile.askBeforeSubmit,
      headless: profile.headless,
      hasWindow: slot?.status === 'running' && slot.session?.hasWindow === true,
      browser: profile.browser,
      createdAt: profile.createdAt,
      status: slot?.deleting ? 'deleting' : (slot?.status ?? 'stopped'),
      pid: slot?.session?.pid ?? null,
    }
  }

  #apiView(profile: Profile): ApiProfile {
    const { id, name, askBeforeSubmit, headless, hasWindow, browser, createdAt, status } = this.#view(profile)
    return { id, name, askBeforeSubmit, headless, hasWindow, browser, createdAt, status }
  }

  #create(name: string, browser?: BrowserKind): Profile {
    const profile = this.#profiles.create(name, browser)
    this.sendState()
    return profile
  }

  #rename(profileId: string, name: string): Profile {
    this.#slot(profileId)
    const profile = this.#profiles.rename(profileId, name)
    // An open question shows the old name, which is what the user judges it by.
    this.#approvals.withdrawAll(
      profileId,
      new EndedError('stale', 'approval_stale', 'The profile was renamed while the user was asked. Check the profile, then try again.'),
    )
    this.sendState()
    return profile
  }

  /** A profile that is being deleted no longer exists for new work. */
  #slot(profileId: string): Slot {
    this.#profiles.get(profileId)
    let slot = this.#slots.get(profileId)
    if (!slot) {
      const done = Promise.resolve()
      slot = {
        profileId,
        status: 'stopped',
        deleting: false,
        session: null,
        launching: done,
        ended: done,
        queue: done,
      }
      this.#slots.set(profileId, slot)
    }
    if (slot.deleting) throw profileNotFound()
    return slot
  }

  /** One operation at a time per profile. Two browsers on one folder would damage it. */
  #enqueue<T>(slot: Slot, work: () => Promise<T>): Promise<T> {
    const run = slot.queue.then(() => {
      if (this.#stopping) throw shuttingDown()
      return work()
    })
    slot.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  #setStatus(slot: Slot, status: Slot['status']): void {
    slot.status = status
    this.sendState()
  }

  /**
   * For the user, who always gets a window. A browser without one is closed and started again. Resolves to the
   * number of tabs of agents that this has closed.
   */
  #open(profileId: string): Promise<number> {
    const slot = this.#slot(profileId)
    // One job of the queue, so that no call of an agent starts the browser in between.
    return this.#enqueue(slot, async () => {
      let closedTabs = 0
      if (slot.session && !slot.session.hasWindow) {
        closedTabs = this.tabs.endProfile(profileId)
        await this.#closeBrowser(slot)
        if (this.#stopping) throw shuttingDown()
      }
      await this.#withBrowser(slot, false, (session) => session.show())
      return closedTabs
    })
  }

  async #openPage(profileId: string, signal: AbortSignal): Promise<OpenPage> {
    const slot = this.#slot(profileId)
    return this.#enqueue(slot, () => {
      const work = async (session: BrowserSession): Promise<OpenPage> => {
        const page = await session.openTab()
        await session.background()
        return { session, page }
      }
      return this.#withBrowser(slot, this.#profiles.get(profileId).headless, work, signal)
    })
  }

  /**
   * Runs the work on the profile's browser, as a part of a job in its queue. The browser is started first if it
   * does not run and only then `headless` counts. Once the signal has fired, nothing new is started.
   */
  async #withBrowser<T>(
    slot: Slot,
    headless: boolean,
    work: (session: BrowserSession) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    if (slot.deleting) throw profileNotFound()
    if (slot.session) {
      try {
        return await work(slot.session)
      } catch (error) {
        // The user can end the browser at any moment, for example by closing the last tab.
        if (!(await within(slot.ended, ENDING_LIMIT_MS))) {
          log.warn('the browser of a profile did not answer', { profileId: slot.profileId, ...errorFields(error) })
          throw new EngineError('internal', 'The browser of this profile does not answer. Close it and try again.')
        }
        if (this.#stopping) throw shuttingDown()
        if (slot.deleting) throw profileNotFound()
      }
    }
    if (signal) {
      // A deadline that is due by now fires first, so no browser starts for a call that is over.
      await sleep(1)
      signal.throwIfAborted()
    }
    const session = await this.#launch(slot, this.#profiles.get(slot.profileId), headless)
    signal?.throwIfAborted()
    try {
      return await work(session)
    } catch (error) {
      if (this.#stopping) throw shuttingDown()
      if (slot.deleting) throw profileNotFound()
      log.warn('the browser ended or hung right after its start', { profileId: slot.profileId, ...errorFields(error) })
      throw launchFailed()
    }
  }

  async #launch(slot: Slot, profile: Profile, headless: boolean): Promise<BrowserSession> {
    // Google Chrome is not the engine's to download.
    const isOwn = profile.browser === 'own'
    if (isOwn && this.#browser.status !== 'ready') throw browserMissing()
    const userDataDir = this.#profiles.ensureFolder(profile.id)
    this.#setStatus(slot, 'starting')
    const launch = this.#driver
      .launch({
        userDataDir,
        downloadsDir: this.#config.downloadsDir,
        sandbox: this.#config.sandbox,
        keychain: profile.keychain,
        headless,
        browser: profile.browser,
      })
      .then((session) => {
        slot.session = session
        session.onPopup((opener, page) => this.tabs.adopt(slot.profileId, { session, page }, opener))
        slot.ended = new Promise((resolve) => {
          session.onClosed(() => {
            slot.session = null
            if (!session.isClosing) {
              log.info('the browser of a profile ended and the engine had not closed it', {
                profileId: slot.profileId,
                ...(session.pid === null ? {} : { pid: session.pid }),
              })
            }
            this.tabs.endProfile(slot.profileId, !session.isClosing)
            this.#setStatus(slot, 'stopped')
            resolve()
          })
        })
        return session
      })
    // Delete and shutdown wait for this before they close the browser. A folder removed during a
    // launch comes back.
    slot.launching = launch.then(
      () => {},
      () => {},
    )
    let session: BrowserSession
    try {
      session = await launch
    } catch (error) {
      this.#setStatus(slot, 'stopped')
      if (this.#stopping) throw shuttingDown()
      log.error('the browser did not start', {
        profileId: profile.id,
        ...(error instanceof LaunchError ? { reason: error.reason } : errorFields(error)),
      })
      if (isOwn) {
        await this.#checkBrowser()
        if (this.#browser.status !== 'ready') {
          this.sendState()
          throw browserMissing()
        }
      }
      throw notStarted(error)
    }
    if (this.#stopping) throw shuttingDown()
    if (slot.deleting) throw profileNotFound()
    if (slot.session !== session) {
      log.error('the browser ended right after its start', { profileId: profile.id })
      throw launchFailed()
    }
    this.#setStatus(slot, 'running')
    return session
  }

  async #closeBrowser(slot: Slot): Promise<void> {
    await slot.launching
    if (!slot.session) return
    this.tabs.endProfile(slot.profileId)
    this.#setStatus(slot, 'closing')
    await slot.session.close()
    await slot.ended
  }

  #delete(profileId: string): Promise<void> {
    const slot = this.#slot(profileId)
    slot.deleting = true
    this.tabs.endProfile(profileId)
    const { message } = profileNotFound()
    this.#approvals.withdrawAll(profileId, new EndedError('profile_closed', 'profile_not_found', message))
    this.sendState()
    const running = this.#enqueue(slot, async () => {
      try {
        await this.#closeBrowser(slot)
        this.#profiles.startDelete(profileId)
      } catch (error) {
        slot.deleting = false
        this.sendState()
        throw error
      }
      this.#slots.delete(profileId)
      if (this.#config.defaultProfile === profileId) this.#config.defaultProfile = null
      this.sendState()
      try {
        await this.#profiles.finishDelete(profileId)
      } catch (error) {
        log.error('a profile folder was not removed', { profileId, ...errorFields(error) })
        throw new EngineError(
          'delete_incomplete',
          `The profile is gone from the list but its folder could not be removed: ${this.#profiles.folder(profileId)}. The engine tries again at its next start.`,
        )
      }
    })
    this.#deletes.add(running)
    const forget = (): void => void this.#deletes.delete(running)
    running.then(forget, forget)
    return running
  }

  // The browser download

  async #checkBrowser(): Promise<void> {
    const { installed } = await this.#driver.status()
    this.#browser = { status: installed ? 'ready' : 'missing', progress: null, error: null }
  }

  /** Starts the download, or joins the running one. */
  #install(): void {
    if (this.#installing || this.#browser.status === 'ready') return
    this.#browser = { status: 'installing', progress: 0, error: null }
    this.sendState()
    this.#installing = this.#download().finally(() => {
      this.#installing = null
    })
  }

  async #download(): Promise<void> {
    const onProgress = (progress: number): void => {
      this.#browser = { status: 'installing', progress, error: null }
      this.sendState()
    }
    try {
      await this.#driver.install(onProgress, this.#abort.signal)
      await this.#checkBrowser()
      if (this.#browser.status !== 'ready') throw new Error('nothing was installed')
    } catch (error) {
      if (this.#stopping) {
        this.#browser = { status: 'missing', progress: null, error: null }
        return
      }
      log.error('the browser download failed', errorFields(error))
      this.#browser = { status: 'failed', progress: null, error: 'install_failed' }
    }
    this.sendState()
  }
}

function hasProfile(store: ProfileStore, profileId: string): boolean {
  return store.all().some(({ id }) => id === profileId)
}

function checkDefaultProfile(store: ProfileStore, profileId: string | null): void {
  if (profileId === null || hasProfile(store, profileId)) return
  throw new EngineError('bad_request', 'The default profile does not exist. Choose another one or send null for none.')
}

function idOfDefault(store: ProfileStore, name: string): string {
  try {
    return store.find(name).id
  } catch {
    throw new EngineError('bad_request', 'There is no profile with the name given in --default-profile. Choose another one or leave the option out.')
  }
}

/** The logins are in the data folder and the engine deletes files there. */
async function checkCaptureDir(folder: string, { dataDir }: DataPaths, fatal = false, hint = 'Choose another one with --capture-dir.'): Promise<void> {
  if (!(await isInside(folder, dataDir))) return
  if (!fatal) throw new EngineError('bad_request', 'The capture folder is inside the data folder of the engine. Choose another one.')
  throw new FatalError(
    'data_dir_unusable',
    `The capture folder is inside the data folder ${dataDir}. ${hint}`,
    2,
  )
}

function portInUse(port: number, code: string, api: StateMessage['api']): EngineError {
  const reason =
    code === 'EADDRINUSE'
      ? `Port ${port} is in use by another program.`
      : `The system did not let the engine open port ${port} (${code}).`
  const now = api.listening ? `The API is still at port ${api.port}.` : 'The API is closed.'
  return new EngineError('port_in_use', `${reason} ${now}`)
}

function shuttingDown(): EngineError {
  return new EngineError('shutting_down', SHUTTING_DOWN)
}

function browserMissing(): EngineError {
  return new EngineError('browser_missing', 'The browser is not downloaded yet. Download it first.')
}

/** What the user is told about a start that failed. */
function notStarted(error: unknown): EngineError {
  switch (error instanceof LaunchError ? error.reason : null) {
    case 'no_display':
      return noDisplay()
    case 'chrome_missing':
      return new EngineError(
        'browser_launch_failed',
        'This profile runs in Google Chrome, which is not installed on this computer. Install Google Chrome, or use a profile that runs in the browser of Tabganger.',
      )
    case 'chrome_no_answer':
      return new EngineError(
        'browser_launch_failed',
        'Google Chrome started and did not answer Tabganger in time. Try once more: a first start on a slow computer can take that long. If it happens again, a policy of a company or of an administrator can be the cause. Tabganger does not get around it. Use a profile that runs in the browser of Tabganger then.',
      )
    default:
      return launchFailed()
  }
}

function launchFailed(): EngineError {
  return new EngineError('browser_launch_failed', 'The browser could not be started for this profile. The engine log has the reason.')
}

function noDisplay(): EngineError {
  return new EngineError(
    'browser_launch_failed',
    'The browser could not be started, because this computer has no screen for a window. Set the profile to run without a window, or start Tabganger under a virtual display.',
  )
}

function dataDirInUse(paths: DataPaths): FatalError {
  const pid = readOwnerPid(paths.pidFile)
  const owner = pid === null ? 'Another engine' : `Another engine (process ${pid})`
  return new FatalError('data_dir_in_use', `${owner} is using the data folder ${paths.dataDir}. Stop it and try again.`, 2)
}
