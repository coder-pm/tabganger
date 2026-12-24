import { spawn } from 'node:child_process'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface InstallOptions {
  browsersDir: string
  tmpDir: string
  onProgress: (fraction: number) => void
  signal: AbortSignal
  /** Another server to download from. For tests. */
  downloadHost?: string
}

/**
 * Downloads the browser with Patchright's own command. The functions behind that command are
 * internal to Patchright, the command is what it supports.
 * It runs under install-child.ts, which ends it when the engine is gone.
 */
export async function installBrowser(options: InstallOptions): Promise<void> {
  options.signal.throwIfAborted()
  const cli = join(dirname(fileURLToPath(import.meta.resolve('patchright/package.json'))), 'cli.js')
  // The sources are TypeScript, the build is JavaScript.
  const wrapper = join(import.meta.dirname, `install-child${extname(import.meta.filename)}`)
  const child = spawn(process.execPath, [wrapper, cli, 'install', 'chromium', '--no-shell'], {
    env: {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: options.browsersDir,
      TMPDIR: options.tmpDir,
      ...(options.downloadHost === undefined ? {} : { PLAYWRIGHT_DOWNLOAD_HOST: options.downloadHost }),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
    // Out of the engine's process group, so Ctrl+C in a terminal can't kill it before it has ended
    // the install command.
    detached: true,
  })
  child.stdin.on('error', () => {})
  const progress = new InstallProgress(options.onProgress)
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => progress.push(chunk))

  const stop = (): void => void child.stdin.destroy()
  options.signal.addEventListener('abort', stop)
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    options.signal.throwIfAborted()
    if (exitCode !== 0) throw new Error('the install command failed')
  } finally {
    options.signal.removeEventListener('abort', stop)
  }
}

/**
 * Reads the output of the install command. It downloads several files and each one starts again at
 * 0%. Only the first file, the browser, drives the bar. A retry prints the same file again, so
 * files are told apart by their label and the bar never goes down.
 */
export class InstallProgress {
  readonly #onProgress: (fraction: number) => void
  #rest = ''
  #browserFile: string | null = null
  #currentFile: string | null = null
  #highest = -1

  constructor(onProgress: (fraction: number) => void) {
    this.#onProgress = onProgress
  }

  push(chunk: string): void {
    const lines = (this.#rest + chunk).split(/[\r\n]/)
    this.#rest = lines.pop() ?? ''
    for (const line of lines) this.#line(line)
  }

  #line(line: string): void {
    const file = /^Downloading (.+) from /.exec(line)?.[1]
    if (file !== undefined) {
      this.#browserFile ??= file
      this.#currentFile = file
      return
    }
    const percent = /\|\s*(\d{1,3})% of /.exec(line)?.[1]
    if (percent === undefined || this.#currentFile !== this.#browserFile) return
    const fraction = Math.min(Number(percent) / 100, 1)
    if (fraction <= this.#highest) return
    this.#highest = fraction
    this.#onProgress(fraction)
  }
}
