type Level = 'info' | 'warn' | 'error'
type Fields = Record<string, string | number | boolean | null>

function write(level: Level, message: string, fields: Fields): void {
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
  info: (message: string, fields: Fields = {}): void => write('info', message, fields),
  warn: (message: string, fields: Fields = {}): void => write('warn', message, fields),
  error: (message: string, fields: Fields = {}): void => write('error', message, fields),
}
