const LEVELS = ['debug', 'info', 'warn', 'error'] as const

export type Level = (typeof LEVELS)[number]
type Fields = Record<string, string | number | boolean | null>

let least: Level = 'info'

/** Lines below this level are not written from here on. */
export function setLogLevel(level: Level): void {
  least = level
}

function write(level: Level, message: string, fields: Fields): void {
  if (LEVELS.indexOf(level) < LEVELS.indexOf(least)) return
  const pairs = Object.entries(fields).map(([key, value]) => {
    const text = String(value)
    return ` ${key}=${/^[^\s"=]+$/.test(text) ? text : JSON.stringify(text)}`
  })
  process.stderr.write(`${new Date().toISOString()} ${level} ${message}${pairs.join('')}\n`)
}

/**
 * One line per entry on stderr. Never pass the token, typed values, cookies or the message of an
 * error from JSON.parse or from the browser library: both quote their input.
 */
export const log = {
  /** Not written unless `setLogLevel` asks for it. */
  debug: (message: string, fields: Fields = {}): void => write('debug', message, fields),
  info: (message: string, fields: Fields = {}): void => write('info', message, fields),
  warn: (message: string, fields: Fields = {}): void => write('warn', message, fields),
  error: (message: string, fields: Fields = {}): void => write('error', message, fields),
}
