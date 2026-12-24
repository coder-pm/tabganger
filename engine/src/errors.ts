import type { ErrorCode, FatalCode } from './protocol.ts'

/** An error with a code the app knows. The message is shown to the user. */
export class EngineError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'EngineError'
    this.code = code
  }
}

/** The engine can't go on. The process reports it and exits with the given code. */
export class FatalError extends Error {
  readonly code: FatalCode
  readonly exitCode: number

  constructor(code: FatalCode, message: string, exitCode: number) {
    super(message)
    this.name = 'FatalError'
    this.code = code
    this.exitCode = exitCode
  }
}

/**
 * What may be logged about an unknown error: its class and system code. The message stays out,
 * because it can quote user input, a URL or the token.
 */
export function errorFields(error: unknown): Record<string, string> {
  if (!(error instanceof Error)) return { error: typeof error }
  const { code } = error as NodeJS.ErrnoException
  return typeof code === 'string' ? { error: error.name, code } : { error: error.name }
}
