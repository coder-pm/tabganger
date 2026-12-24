import { randomBytes } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { FatalError } from './errors.ts'
import { MIN_TOKEN_LENGTH } from './protocol.ts'

/** Reads the token of standalone mode. Creates the file with a fresh token if it is missing. */
export function readOrCreateToken(file: string): string {
  let fd: number
  try {
    // Refuses a symlink: whoever placed it would choose which file is read. Without O_NONBLOCK
    // opening a named pipe would hang.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return createToken(file)
    throw invalid(file, 'it must be a regular file that you can read')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw invalid(file, 'it must be a regular file')
    if (stat.uid !== process.getuid?.()) throw invalid(file, 'it must belong to you')
    if ((stat.mode & 0o777) !== 0o600) throw invalid(file, 'its permissions must be 0600')
    const token = readFileSync(fd, 'utf8').trim()
    if (token.length < MIN_TOKEN_LENGTH) {
      throw invalid(file, `the token must have at least ${MIN_TOKEN_LENGTH} characters`)
    }
    return token
  } finally {
    closeSync(fd)
  }
}

function createToken(file: string): string {
  const token = randomBytes(32).toString('base64url')
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const fd = openSync(file, 'wx', 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, `${token}\n`)
    } finally {
      closeSync(fd)
    }
  } catch {
    throw invalid(file, 'it does not exist and could not be created')
  }
  return token
}

function invalid(file: string, reason: string): FatalError {
  return new FatalError('token_file_invalid', `The token file ${file} can't be used: ${reason}.`, 2)
}
