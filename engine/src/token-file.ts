import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FatalError } from './errors.ts'
import { MIN_TOKEN_LENGTH } from './protocol.ts'

/** Reads the token of standalone mode. Creates the file with a fresh token if it is missing. */
export function readOrCreateToken(file: string): string {
  const token = readToken(file, true)
  removeLeftovers(file)
  return token
}

/** A start that was ended while it made the file can have left its unfinished one. Another start may be writing a young one. */
function removeLeftovers(file: string): void {
  const folder = dirname(file)
  try {
    for (const name of readdirSync(folder)) {
      if (!name.startsWith(basename(file)) || !TEMPORARY.test(name.slice(basename(file).length))) continue
      const path = join(folder, name)
      const entry = lstatSync(path)
      if (entry.isFile() && Date.now() - entry.mtimeMs > LEFTOVER_MS) rmSync(path, { force: true })
    }
  } catch {
    // The token is read. A leftover that stays does no harm.
  }
}

function readToken(file: string, creates: boolean): string {
  let fd: number
  try {
    fd = openToRead(file)
  } catch (error) {
    if (creates && (error as NodeJS.ErrnoException).code === 'ENOENT') return createToken(file)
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

function openToRead(file: string): number {
  // Refuses a symlink: whoever placed it would choose which file is read. Without O_NONBLOCK
  // opening a named pipe would hang.
  return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
}

/** What the file holds now. Null when there is no regular file that can be read. Never makes one. */
export function heldToken(file: string): string | null {
  try {
    const fd = openToRead(file)
    try {
      return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8').trim() : null
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/** A token of 256 bits. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

/** Puts the token in the place of the one in the file. A crash leaves the old one or the new one. When it fails, the file stays as it was. */
export function replaceToken(file: string, token: string): void {
  const temporary = temporaryOf(file)
  try {
    writeNew(temporary, `${token}\n`)
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/** Makes the file with a fresh token. When another start was faster, its file is read and stays. */
export function createToken(file: string): string {
  const token = randomToken()
  let isMade: boolean
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    isMade = putFile(file, `${token}\n`)
  } catch {
    throw invalid(file, 'it does not exist and could not be created')
  }
  return isMade ? token : readToken(file, false)
}

/** What the name of the file that is written first has behind the name of the token file. */
export const TEMPORARY = /^\.[0-9a-f]{16}\.tmp$/
/** No start takes that long to put its file in place. */
const LEFTOVER_MS = 60_000

function temporaryOf(file: string): string {
  return `${file}.${randomBytes(8).toString('hex')}.tmp`
}

/** Puts a whole file in place, so that nobody reads half of it. Returns false when one is there already. */
function putFile(file: string, content: string): boolean {
  const temporary = temporaryOf(file)
  try {
    writeNew(temporary, content)
    try {
      // Unlike a rename this never takes the place of a file.
      linkSync(temporary, file)
      return true
    } catch (error) {
      if (isThere(error)) return false
    }
  } finally {
    rmSync(temporary, { force: true })
  }
  // The file system has no hard links. This way the file is empty for a moment, so another start at that moment can
  // still read it too early.
  try {
    writeNew(file, content)
    return true
  } catch (error) {
    if (isThere(error)) return false
    throw error
  }
}

function writeNew(file: string, content: string): void {
  const fd = openSync(file, 'wx', 0o600)
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, content)
    fsyncSync(fd)
  } catch (error) {
    rmSync(file, { force: true })
    throw error
  } finally {
    closeSync(fd)
  }
}

function isThere(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function invalid(file: string, reason: string): FatalError {
  return new FatalError('token_file_invalid', `The token file ${file} can't be used: ${reason}.`, 2)
}
