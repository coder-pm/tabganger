import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { ApproveMode } from './args.ts'
import type { BrowserDriver, BrowserSession } from './browser/driver.ts'
import { LaunchError } from './browser/driver.ts'
import { checkDataFolder, dataDirUnusable, refuseManagedFolder } from './data-folder.ts'
import { EngineError, errorFields, FatalError } from './errors.ts'
import { DataLock, readOwnerPid } from './lock.ts'
import { log } from './log.ts'
import type { DataPaths } from './paths.ts'
import { dataPaths } from './paths.ts'
import type { Profile } from './profiles.ts'
import { profileNotFound, ProfileStore } from './profiles.ts'
import type { BrowserView, Command, EngineMessage, ProfileStatus, ProfileView, StateMessage } from './protocol.ts'
import { PROTOCOL_VERSION } from './protocol.ts'
import { within } from './time.ts'

const LOCK_WAIT_MS = 15_000
const CLOSE_ALL_LIMIT_MS = 5_000
const KILL_WAIT_MS = 1_000
const ENDING_LIMIT_MS = 5_000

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
  sandbox: boolean
  approve: ApproveMode
  /** Standalone only. The file may be inside the data folder. */
  tokenFile?: string
  lockWaitMs?: number
  closeLimitMs?: number
}

export interface EngineOptions {
  config: EngineConfig
  driver: BrowserDriver
  send: (message: EngineMessage) => void
}

/** What the engine knows about one profile's browser. */
interface Slot {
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

export class Engine {
  readonly #config: EngineConfig
  readonly #paths: DataPaths
  readonly #driver: BrowserDriver
  readonly #send: (message: EngineMessage) => void
  readonly #slots = new Map<string, Slot>()
  readonly #abort = new AbortController()
  /** Deletes that have not settled. A deleted profile leaves the slots before its folder is gone. */
  readonly #deletes = new Set<Promise<void>>()
  #browser: BrowserView = { status: 'missing', progress: null, error: null }
  #lock: DataLock | null = null
  #store: ProfileStore | null = null
  #starting: Promise<void> | null = null
  #installing: Promise<void> | null = null
  #stopped: Promise<boolean> | null = null

  constructor(options: EngineOptions) {
    this.#config = { ...options.config }
    this.#paths = dataPaths(options.config.dataDir)
    this.#driver = options.driver
    this.#send = options.send
  }

  /** Takes the data folder and loads it. Rejects with a FatalError. Sends nothing. */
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
        await this.start().catch(() => {})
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

  sendState(): void {
    const state: StateMessage = {
      type: 'state',
      engine: { version: ENGINE_VERSION, protocol: PROTOCOL_VERSION },
      browser: { ...this.#browser },
      api: { listening: false, port: this.#config.port, error: null },
      profiles: this.#views(),
      attention: [],
      approvals: [],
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
      else if (slot.status === 'starting') this.#driver.kill(this.#profiles.folder(profileId))
    }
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
      this.#lock = await DataLock.acquire(
        paths.lockFile,
        paths.pidFile,
        this.#config.lockWaitMs ?? LOCK_WAIT_MS,
        signal,
      )
      if (!this.#lock) throw dataDirInUse(paths)
      // Checked again: the app may have taken the folder while this engine waited for the lock.
      if (this.#config.managed) writeFileSync(paths.managedMarker, '', { mode: 0o600 })
      else refuseManagedFolder(paths)

      const store = await ProfileStore.load(paths)
      rmSync(paths.tmpDir, { recursive: true, force: true })
      mkdirSync(paths.tmpDir, { mode: 0o700 })
      await this.#checkBrowser()
      signal.throwIfAborted()
      this.#store = store
    } catch (error) {
      if (error instanceof FatalError || signal.aborted) throw error
      log.error('the start failed', errorFields(error))
      throw dataDirUnusable(paths)
    }
  }

  async #stop(): Promise<boolean> {
    this.#abort.abort(shuttingDown())
    await this.#starting?.catch(() => {})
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
    // If something still uses the folder, the lock stays until the process is gone.
    if (clean) this.#lock?.release()
    return clean
  }

  async #run(command: Command): Promise<Record<string, unknown>> {
    switch (command.type) {
      case 'profiles.list':
        return { profiles: this.#views() }
      case 'profiles.create': {
        const profile = this.#profiles.create(command.name)
        this.sendState()
        return { profile: this.#view(profile) }
      }
      case 'profiles.rename': {
        this.#slot(command.profileId)
        const profile = this.#profiles.rename(command.profileId, command.name)
        this.sendState()
        return { profile: this.#view(profile) }
      }
      case 'profiles.update': {
        this.#slot(command.profileId)
        const profile = this.#profiles.setAskBeforeSubmit(command.profileId, command.askBeforeSubmit)
        this.sendState()
        return { profile: this.#view(profile) }
      }
      case 'profiles.delete':
        await this.#delete(command.profileId)
        return {}
      case 'profile.open':
        await this.#open(command.profileId)
        return {}
      case 'profile.close': {
        const slot = this.#slot(command.profileId)
        await this.#enqueue(slot, () => this.#closeBrowser(slot))
        return {}
      }
      case 'browser.install':
        this.#install()
        return {}
      case 'settings.update': {
        const { token, port, captureDir, defaultProfile } = command
        if (token !== undefined) this.#config.token = token
        if (port !== undefined) this.#config.port = port
        if (captureDir !== undefined) this.#config.captureDir = captureDir
        if (defaultProfile !== undefined) this.#config.defaultProfile = defaultProfile
        this.sendState()
        return {}
      }
      case 'approval.resolve':
        throw new EngineError('unknown_command', 'This engine has no approvals.')
      case 'configure':
      case 'shutdown':
        return {}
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
      createdAt: profile.createdAt,
      status: slot?.deleting ? 'deleting' : (slot?.status ?? 'stopped'),
      pid: slot?.session?.pid ?? null,
    }
  }

  /** A profile that is being deleted no longer exists for new work. */
  #slot(profileId: string): Slot {
    this.#profiles.get(profileId)
    let slot = this.#slots.get(profileId)
    if (!slot) {
      const done = Promise.resolve()
      slot = { status: 'stopped', deleting: false, session: null, launching: done, ended: done, queue: done }
      this.#slots.set(profileId, slot)
    }
    if (slot.deleting) throw profileNotFound()
    return slot
  }

  /** One operation at a time per profile. Two browsers on one folder would damage it. */
  #enqueue(slot: Slot, work: () => Promise<void>): Promise<void> {
    const run = slot.queue.then(() => {
      if (this.#stopping) throw shuttingDown()
      return work()
    })
    slot.queue = run.catch(() => {})
    return run
  }

  #setStatus(slot: Slot, status: Slot['status']): void {
    slot.status = status
    this.sendState()
  }

  #open(profileId: string): Promise<void> {
    const slot = this.#slot(profileId)
    return this.#enqueue(slot, async () => {
      if (slot.deleting) throw profileNotFound()
      if (slot.session) {
        try {
          await slot.session.show()
          return
        } catch {
          // The user can end the browser at any moment, for example by closing the last tab.
          if (!(await within(slot.ended, ENDING_LIMIT_MS))) {
            throw new EngineError('internal', 'The browser of this profile does not answer. Close it and try again.')
          }
          if (this.#stopping) throw shuttingDown()
          if (slot.deleting) throw profileNotFound()
        }
      }
      await this.#launch(slot, this.#profiles.get(profileId))
    })
  }

  async #launch(slot: Slot, profile: Profile): Promise<void> {
    if (this.#browser.status !== 'ready') throw browserMissing()
    const userDataDir = this.#profiles.ensureFolder(profile.id)
    this.#setStatus(slot, 'starting')
    const launch = this.#driver
      .launch({
        userDataDir,
        downloadsDir: this.#config.downloadsDir,
        sandbox: this.#config.sandbox,
        keychain: profile.keychain,
      })
      .then((session) => {
        slot.session = session
        slot.ended = new Promise((resolve) => {
          session.onClosed(() => {
            slot.session = null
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
      await this.#checkBrowser()
      if (this.#browser.status !== 'ready') {
        this.sendState()
        throw browserMissing()
      }
      throw launchFailed()
    }
    if (this.#stopping) throw shuttingDown()
    if (slot.deleting) throw profileNotFound()
    if (slot.session !== session) {
      log.error('the browser ended right after its start', { profileId: profile.id })
      throw launchFailed()
    }
    this.#setStatus(slot, 'running')
    try {
      await session.show()
    } catch (error) {
      if (this.#stopping) throw shuttingDown()
      if (slot.deleting) throw profileNotFound()
      log.warn('the browser ended or hung right after its start', { profileId: profile.id, ...errorFields(error) })
      throw launchFailed()
    }
  }

  async #closeBrowser(slot: Slot): Promise<void> {
    await slot.launching
    if (!slot.session) return
    this.#setStatus(slot, 'closing')
    await slot.session.close()
    await slot.ended
  }

  #delete(profileId: string): Promise<void> {
    const slot = this.#slot(profileId)
    slot.deleting = true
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

function shuttingDown(): EngineError {
  return new EngineError('shutting_down', 'The engine is shutting down.')
}

function browserMissing(): EngineError {
  return new EngineError('browser_missing', 'The browser is not downloaded yet. Download it first.')
}

function launchFailed(): EngineError {
  return new EngineError('browser_launch_failed', 'The browser could not be started for this profile. The engine log has the reason.')
}

function dataDirInUse(paths: DataPaths): FatalError {
  const pid = readOwnerPid(paths.pidFile)
  const owner = pid === null ? 'Another engine' : `Another engine (process ${pid})`
  return new FatalError('data_dir_in_use', `${owner} is using the data folder ${paths.dataDir}. Stop it and try again.`, 2)
}
