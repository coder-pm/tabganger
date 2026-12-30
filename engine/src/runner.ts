import { Console } from 'node:console'
import type { StandaloneArgs } from './args.ts'
import type { BrowserDriver } from './browser/driver.ts'
import { PatchrightDriver } from './browser/patchright.ts'
import { checkDataFolder, refuseManagedFolder } from './data-folder.ts'
import type { Engine, EngineConfig } from './engine.ts'
import { createEngine } from './engine.ts'
import { cleanEnvironment } from './environment.ts'
import { errorFields, FatalError } from './errors.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { dataPaths, defaultCaptureDir, defaultDataDir, defaultDownloadsDir } from './paths.ts'
import type { EngineMessage } from './protocol.ts'
import { within } from './time.ts'
import { readOrCreateToken } from './token-file.ts'

const SHUTDOWN_LIMIT_MS = 8_000
/**
 * A folder that is only slow gets this time at the end, for example one on a disk that has to wake up. One that
 * does not answer would keep the process for ever.
 */
const WATCHED_LIMIT_MS = 3_000

/** Lets a test start the same process with other limits or with a driver it can watch. */
export interface RunnerOverrides {
  lockWaitMs?: number
  /** How long all browsers together may take to close. */
  closeLimitMs?: number
  /** How long the whole shutdown may take. */
  shutdownLimitMs?: number
  /** The limits of the API. */
  limits?: Partial<Limits>
  /** The time of day at an answer to a question. */
  now?: () => number
  sandbox?: boolean
  browsersDir?: string
  createDriver?: (dirs: { browsersDir: string; tmpDir: string }) => BrowserDriver
}

/** What stands between the engine and whoever uses this process. */
export interface FrontEnd {
  /** Everything that the engine says. */
  message: (message: EngineMessage) => void
  /** The process ends because of this, after everything else was said. */
  fatal: (error: FatalError) => void
  /** Called once, before the engine stops. */
  stopping: () => void
  /** Another engine uses the data folder. The start waits this long for it to end. */
  waiting?: (limitMs: number) => void
}

interface Exit {
  code: number
  fatal?: FatalError
}

/** Must run before anything else in a process with an engine. */
export function prepareProcess(): void {
  cleanEnvironment()
  // Stdout is for the front end. Nothing else may write there.
  globalThis.console = new Console(process.stderr, process.stderr)
}

/** One engine in this process: its start, the signals, the shutdown and the exit. */
export class Runner {
  readonly #front: FrontEnd
  readonly #overrides: RunnerOverrides
  /** Work that still has to send its reply before the process ends. */
  readonly #unanswered = new Set<Promise<void>>()
  /** Work that may never end. */
  readonly #watched = new Set<Promise<unknown>>()
  #engine: Engine | null = null
  #stopping = false

  constructor(front: FrontEnd, overrides: RunnerOverrides) {
    this.#front = front
    this.#overrides = overrides
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => this.shutdown(signal))
    process.on('uncaughtException', (error) => {
      log.error('crash', { ...errorFields(error), at: firstFrame(error) })
      this.shutdown('crash', { code: 1 })
    })
  }

  get engine(): Engine | null {
    return this.#engine
  }

  get stopping(): boolean {
    return this.#stopping
  }

  /**
   * Resolves to null when the process stops in the meantime. Rejects like the start of the engine. An
   * engine that did not start stays until it is discarded.
   */
  async start(config: EngineConfig, browsersDir: string): Promise<Engine | null> {
    const { tmpDir } = dataPaths(config.dataDir)
    const createDriver = this.#overrides.createDriver ?? ((dirs) => new PatchrightDriver(dirs))
    const { message: send, waiting: onLockWait } = this.#front
    const starting = createEngine({ config, driver: createDriver({ browsersDir, tmpDir }), send, onLockWait })
    this.#engine = starting
    try {
      await starting.start()
    } catch (error) {
      if (!this.#stopping) throw error
    }
    return this.#stopping ? null : starting
  }

  /** Frees the data folder for another start. */
  async discard(): Promise<void> {
    await this.#engine?.stop()
    this.#engine = null
  }

  track(work: Promise<void>): void {
    this.#unanswered.add(work)
    void work.finally(() => this.#unanswered.delete(work))
  }

  /**
   * For file calls on a folder that may not answer. The end waits for them only for a short time. Node can't exit
   * while such a call is under way, so the process is killed then.
   */
  watch(work: Promise<unknown>): void {
    this.#watched.add(work)
    const forget = (): void => void this.#watched.delete(work)
    // The promise of `finally` would reject with the work and nobody would handle it.
    void work.then(forget, forget)
  }

  shutdown(reason: string, exit: Exit = { code: 0 }): void {
    if (this.#stopping) return
    this.#stopping = true
    this.#front.stopping()
    log.info('stopping', { reason })
    setTimeout(() => {
      log.error('the shutdown took too long')
      this.#engine?.killBrowsers()
      killSelf()
    }, this.#overrides.shutdownLimitMs ?? SHUTDOWN_LIMIT_MS)
    void (async () => {
      const clean = this.#engine ? await this.#engine.stop() : true
      await Promise.all(this.#unanswered)
      await within(this.#watchedEnded(), WATCHED_LIMIT_MS)
      if (exit.fatal) this.#front.fatal(exit.fatal)
      // The callback runs after every earlier write, also when the reader is gone.
      process.stdout.write('', () => (clean && this.#watched.size === 0 ? process.exit(exit.code) : killSelf()))
    })().catch((error: unknown) => {
      log.error('the shutdown failed', errorFields(error))
      this.#engine?.killBrowsers()
      if (this.#watched.size > 0) killSelf()
      else process.exit(1)
    })
  }

  async #watchedEnded(): Promise<void> {
    // A loop, in case more begins during the wait. The prompt begins none once Tabganger is stopping.
    while (this.#watched.size > 0) await Promise.all(this.#watched)
  }

  fail(error: FatalError): void {
    this.shutdown(error.code, { code: error.exitCode, fatal: error })
  }
}

/** The settings of an engine that no app starts. Creates the token file. Throws a FatalError. */
export function standaloneConfig(
  args: StandaloneArgs,
  overrides: RunnerOverrides,
): { config: EngineConfig; browsersDir: string; tokenFile: string } {
  const paths = dataPaths(args.dataDir ?? defaultDataDir())
  const tokenFile = args.tokenFile ?? paths.tokenFile
  // Before the token file is created, so that a refused folder stays as it was.
  refuseManagedFolder(paths)
  checkDataFolder(paths, tokenFile)
  const config: EngineConfig = {
    managed: false,
    dataDir: paths.dataDir,
    token: readOrCreateToken(tokenFile),
    port: args.port,
    captureDir: args.captureDir ?? defaultCaptureDir(),
    downloadsDir: args.downloadsDir ?? defaultDownloadsDir(),
    defaultProfile: null,
    sandbox: overrides.sandbox ?? args.sandbox,
    approve: args.approve,
    tokenFile,
    ...limits(overrides),
  }
  return { config, browsersDir: args.browsersDir ?? overrides.browsersDir ?? paths.browsersDir, tokenFile }
}

export function limits({
  lockWaitMs,
  closeLimitMs,
  limits,
  now,
}: RunnerOverrides): Pick<EngineConfig, 'lockWaitMs' | 'closeLimitMs' | 'limits' | 'now'> {
  return {
    ...(lockWaitMs === undefined ? {} : { lockWaitMs }),
    ...(closeLimitMs === undefined ? {} : { closeLimitMs }),
    ...(limits === undefined ? {} : { limits }),
    ...(now === undefined ? {} : { now }),
  }
}

function killSelf(): void {
  process.kill(process.pid, 'SIGKILL')
}

/** Where an error came from. Only the location, because the message can quote private data. */
function firstFrame(error: Error): string {
  return /^\s+at (.+)$/m.exec(error.stack ?? '')?.[1] ?? 'unknown'
}
