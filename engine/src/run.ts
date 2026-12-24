import { Console } from 'node:console'
import { resolve } from 'node:path'
import type { StandaloneArgs } from './args.ts'
import { parseArguments, USAGE } from './args.ts'
import type { BrowserDriver } from './browser/driver.ts'
import { PatchrightDriver } from './browser/patchright.ts'
import { checkDataFolder, refuseManagedFolder } from './data-folder.ts'
import type { Engine, EngineConfig } from './engine.ts'
import { createEngine, ENGINE_VERSION, SHUTTING_DOWN } from './engine.ts'
import { cleanEnvironment } from './environment.ts'
import { EngineError, errorFields, FatalError } from './errors.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { dataPaths, defaultCaptureDir, defaultDataDir, defaultDownloadsDir } from './paths.ts'
import type { ConfigureCommand, EngineMessage, ErrorCode } from './protocol.ts'
import { encodeMessage, LineReader, parseCommand, PROTOCOL_VERSION } from './protocol.ts'
import { readOrCreateToken } from './token-file.ts'

const CONFIGURE_WAIT_MS = 10_000
const SHUTDOWN_LIMIT_MS = 8_000
const PARENT_CHECK_MS = 2_000

/** Lets a test start the same process with other limits or with a driver it can watch. */
export interface RunOverrides {
  configureWaitMs?: number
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

interface Exit {
  code: number
  fatal?: FatalError
}

/** Runs the engine in this process: arguments, stdin and stdout, signals and exit. */
export function runEngine(argv: string[], overrides: RunOverrides = {}): void {
  cleanEnvironment()
  // Stdout carries the messages. Nothing else may write there.
  globalThis.console = new Console(process.stderr, process.stderr)

  const args = parseArguments(argv)
  if (!args) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }
  const managed = args.mode === 'managed'

  let engine: Engine | null = null
  let stopping = false
  let configureTimer: NodeJS.Timeout | undefined
  /** Work that still has to send its reply before the process ends. */
  const unanswered = new Set<Promise<void>>()

  const send = (message: EngineMessage): void => {
    process.stdout.write(encodeMessage(message))
  }
  const refuse = (id: string, code: ErrorCode, message: string): void => {
    send({ type: 'reply', id, ok: false, error: { code, message } })
  }
  const track = (work: Promise<void>): void => {
    unanswered.add(work)
    void work.finally(() => unanswered.delete(work))
  }

  const shutdown = (reason: string, exit: Exit = { code: 0 }): void => {
    if (stopping) return
    stopping = true
    clearTimeout(configureTimer)
    log.info('stopping', { reason })
    setTimeout(() => {
      log.error('the shutdown took too long')
      engine?.killBrowsers()
      killSelf()
    }, overrides.shutdownLimitMs ?? SHUTDOWN_LIMIT_MS)
    void (async () => {
      const clean = engine ? await engine.stop() : true
      await Promise.all(unanswered)
      if (exit.fatal) send({ type: 'fatal', code: exit.fatal.code, message: exit.fatal.message })
      // The callback runs after every earlier write, also when the reader is gone.
      process.stdout.write('', () => (clean ? process.exit(exit.code) : killSelf()))
    })().catch((error: unknown) => {
      log.error('the shutdown failed', errorFields(error))
      engine?.killBrowsers()
      process.exit(1)
    })
  }
  const fail = (error: FatalError): void => shutdown(error.code, { code: error.exitCode, fatal: error })

  const waitForConfigure = (): void => {
    if (stopping) return
    configureTimer = setTimeout(() => {
      fail(new FatalError('configure_missing', 'The engine got no settings from the app in time.', 3))
    }, overrides.configureWaitMs ?? CONFIGURE_WAIT_MS)
  }

  const start = async (config: EngineConfig, browsersDir: string, configureId: string | null): Promise<void> => {
    const { tmpDir } = dataPaths(config.dataDir)
    const createDriver = overrides.createDriver ?? ((dirs) => new PatchrightDriver(dirs))
    const starting = createEngine({ config, driver: createDriver({ browsersDir, tmpDir }), send })
    engine = starting
    try {
      await starting.start()
    } catch (error) {
      if (error instanceof FatalError && !stopping) return fail(error)
      if (error instanceof EngineError && configureId !== null && !stopping) {
        // The settings are wrong. The app may send better ones, for which the data folder is free.
        await starting.stop()
        engine = null
        waitForConfigure()
        return refuse(configureId, error.code, error.message)
      }
      if (!stopping) throw error
    }
    if (stopping) {
      if (configureId !== null) refuse(configureId, 'shutting_down', SHUTTING_DOWN)
      return
    }
    if (configureId !== null) {
      const result = { version: ENGINE_VERSION, protocol: PROTOCOL_VERSION, dataDir: config.dataDir }
      send({ type: 'reply', id: configureId, ok: true, result })
    }
    starting.sendState()
  }

  const configure = (command: ConfigureCommand): void => {
    clearTimeout(configureTimer)
    const paths = dataPaths(command.dataDir ? resolve(command.dataDir) : defaultDataDir())
    const config: EngineConfig = {
      managed: true,
      dataDir: paths.dataDir,
      token: command.token,
      port: command.port,
      captureDir: command.captureDir ?? defaultCaptureDir(),
      downloadsDir: command.downloadsDir ?? defaultDownloadsDir(),
      defaultProfile: command.defaultProfile ?? null,
      sandbox: overrides.sandbox ?? true,
      approve: 'ask',
      ...limits(overrides),
    }
    track(start(config, overrides.browsersDir ?? paths.browsersDir, command.id))
  }

  const onLine = (line: string, bytes: number): void => {
    const parsed = parseCommand(line)
    if (parsed.kind === 'unanswerable') return log.warn('a line without a valid command was ignored', { bytes })
    const [id, type] =
      parsed.kind === 'command' ? [parsed.command.id, parsed.command.type] : [parsed.id, parsed.type]

    if (!engine) {
      if (stopping) return refuse(id, 'shutting_down', SHUTTING_DOWN)
      if (parsed.kind === 'command' && parsed.command.type === 'configure') return configure(parsed.command)
      if (parsed.kind === 'other_protocol') {
        return fail(
          new FatalError(
            'protocol_unsupported',
            `The engine speaks protocol ${PROTOCOL_VERSION}. The app and the engine are from different versions. Install Tabganger again.`,
            3,
          ),
        )
      }
      if (type !== null && type !== 'configure') {
        return refuse(id, 'not_configured', 'The engine has no settings yet. Send "configure" first.')
      }
    } else if (type === 'configure') {
      return refuse(id, 'already_configured', 'The engine already has its settings.')
    }
    if (parsed.kind === 'invalid') return refuse(id, parsed.code, parsed.message)
    if (!engine || parsed.kind !== 'command') return
    track(engine.handle(parsed.command))
    if (type === 'shutdown') shutdown('command')
  }

  const onTooLong = (): void => {
    if (managed) fail(new FatalError('line_too_long', 'The engine got a message over 1 MB.', 3))
    else log.warn('a line over 1 MB was ignored')
  }

  const appIsGone = (reason: string): void => {
    if (managed) shutdown(reason)
  }

  // When the app dies both pipes break. Without listeners the next write would crash the engine
  // in the middle of closing its browsers.
  process.stdout.on('error', () => appIsGone('stdout closed'))
  process.stderr.on('error', () => appIsGone('stderr closed'))
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => shutdown(signal))
  process.on('uncaughtException', (error) => {
    log.error('crash', { ...errorFields(error), at: firstFrame(error) })
    shutdown('crash', { code: 1 })
  })

  const reader = new LineReader(onLine, onTooLong)
  process.stdin.on('data', (chunk: Buffer) => reader.push(chunk))
  for (const event of ['end', 'close', 'error']) process.stdin.on(event, () => appIsGone('stdin closed'))

  // Also keeps the process alive in standalone mode after stdin has closed.
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) appIsGone('parent process gone')
  }, PARENT_CHECK_MS)

  if (args.mode === 'managed') {
    waitForConfigure()
    return
  }
  try {
    const { config, browsersDir, tokenFile } = standaloneConfig(args, overrides)
    log.info('standalone engine', { dataFolder: config.dataDir, tokenFile })
    track(start(config, browsersDir, null))
  } catch (error) {
    if (!(error instanceof FatalError)) throw error
    fail(error)
  }
}

function standaloneConfig(
  args: StandaloneArgs,
  overrides: RunOverrides,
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

function limits({
  lockWaitMs,
  closeLimitMs,
  limits,
  now,
}: RunOverrides): Pick<EngineConfig, 'lockWaitMs' | 'closeLimitMs' | 'limits' | 'now'> {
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
