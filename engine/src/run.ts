import { resolve } from 'node:path'
import { parseArguments, USAGE } from './args.ts'
import type { Engine, EngineConfig } from './engine.ts'
import { ENGINE_VERSION, SHUTTING_DOWN } from './engine.ts'
import { EngineError, FatalError } from './errors.ts'
import { log } from './log.ts'
import { dataPaths, defaultCaptureDir, defaultDataDir, defaultDownloadsDir } from './paths.ts'
import type { ConfigureCommand, EngineMessage, ErrorCode } from './protocol.ts'
import { encodeMessage, LineReader, parseCommand, PROTOCOL_VERSION } from './protocol.ts'
import type { RunnerOverrides } from './runner.ts'
import { limits, prepareProcess, Runner, standaloneConfig } from './runner.ts'

const CONFIGURE_WAIT_MS = 10_000
const PARENT_CHECK_MS = 2_000

export interface RunOverrides extends RunnerOverrides {
  configureWaitMs?: number
}

/** Runs the engine in this process with JSON lines on stdin and stdout. */
export function runEngine(argv: string[], overrides: RunOverrides = {}): void {
  prepareProcess()

  const args = parseArguments(argv)
  if (!args) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }
  const managed = args.mode === 'managed'

  let configureTimer: NodeJS.Timeout | undefined

  const send = (message: EngineMessage): void => {
    process.stdout.write(encodeMessage(message))
  }
  const refuse = (id: string, code: ErrorCode, message: string): void => {
    send({ type: 'reply', id, ok: false, error: { code, message } })
  }
  const runner = new Runner(
    {
      message: send,
      fatal: ({ code, message }) => send({ type: 'fatal', code, message }),
      stopping: () => clearTimeout(configureTimer),
    },
    overrides,
  )

  const waitForConfigure = (): void => {
    if (runner.stopping) return
    configureTimer = setTimeout(() => {
      runner.fail(new FatalError('configure_missing', 'The engine got no settings from the app in time.', 3))
    }, overrides.configureWaitMs ?? CONFIGURE_WAIT_MS)
  }

  const start = async (config: EngineConfig, browsersDir: string, configureId: string | null): Promise<void> => {
    let engine: Engine | null
    try {
      engine = await runner.start(config, browsersDir)
    } catch (error) {
      if (error instanceof FatalError) return runner.fail(error)
      if (error instanceof EngineError && configureId !== null) {
        // The settings are wrong. The app may send better ones, for which the data folder is free.
        await runner.discard()
        waitForConfigure()
        return refuse(configureId, error.code, error.message)
      }
      throw error
    }
    if (!engine) {
      if (configureId !== null) refuse(configureId, 'shutting_down', SHUTTING_DOWN)
      return
    }
    if (configureId !== null) {
      const result = { version: ENGINE_VERSION, protocol: PROTOCOL_VERSION, dataDir: config.dataDir }
      send({ type: 'reply', id: configureId, ok: true, result })
    }
    engine.sendState()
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
    runner.track(start(config, overrides.browsersDir ?? paths.browsersDir, command.id))
  }

  const onLine = (line: string, bytes: number): void => {
    const parsed = parseCommand(line)
    if (parsed.kind === 'unanswerable') return log.warn('a line without a valid command was ignored', { bytes })
    const [id, type] =
      parsed.kind === 'command' ? [parsed.command.id, parsed.command.type] : [parsed.id, parsed.type]

    const { engine } = runner
    if (!engine) {
      if (runner.stopping) return refuse(id, 'shutting_down', SHUTTING_DOWN)
      if (parsed.kind === 'command' && parsed.command.type === 'configure') return configure(parsed.command)
      if (parsed.kind === 'other_protocol') {
        return runner.fail(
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
    runner.track(engine.handle(parsed.command))
    if (type === 'shutdown') runner.shutdown('command')
  }

  const onTooLong = (): void => {
    if (managed) runner.fail(new FatalError('line_too_long', 'The engine got a message over 1 MB.', 3))
    else log.warn('a line over 1 MB was ignored')
  }

  const appIsGone = (reason: string): void => {
    if (managed) runner.shutdown(reason)
  }

  // When the app dies both pipes break. Without listeners the next write would crash the engine
  // in the middle of closing its browsers.
  process.stdout.on('error', () => appIsGone('stdout closed'))
  process.stderr.on('error', () => appIsGone('stderr closed'))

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
    runner.track(start(config, browsersDir, null))
  } catch (error) {
    if (!(error instanceof FatalError)) throw error
    runner.fail(error)
  }
}
