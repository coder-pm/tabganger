import type { Dir } from 'node:fs'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, mkdir, open, opendir, readdir, realpath, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ApiError } from './api/errors.ts'
import { isInside } from './capture.ts'
import { errorFields } from './errors.ts'
import { randomLetters } from './ids.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { dataPaths } from './paths.ts'

const COPY_BYTES = 1024 * 1024
/** What tells whether a file is still the one the user was asked about. */
const FACTS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const

/** Entries of the data folder that are looked at at the same time. */
const CHECKED_AT_ONCE = 64
const IN_DATA_FOLDER = 'The file is in the data folder of the engine. Files in there are never uploaded. Choose another file.'

type UploadLimits = Pick<Limits, 'uploadBytes' | 'uploadCheckMs' | 'uploadCheckEntries'>
type Facts = Record<(typeof FACTS)[number], bigint>

/**
 * A file that an agent wants to upload. It is opened once and everything goes through that: the path can
 * lead to another file at any moment. Whoever has it closes it.
 */
export class UploadFile {
  /** Without any links in it. */
  readonly path: string
  readonly size: number
  readonly #given: string
  readonly #handle: FileHandle
  readonly #facts: Facts

  private constructor(given: string, path: string, handle: FileHandle, facts: Facts) {
    this.path = path
    this.size = Number(facts.size)
    this.#given = given
    this.#handle = handle
    this.#facts = facts
  }

  /**
   * Checks the file. An agent could send any file to a page of its own and read it there, so the user is
   * asked about each one after this.
   */
  static async open(given: string, dataDir: string, limits: UploadLimits, step: Step): Promise<UploadFile> {
    const { uploadBytes: maxBytes } = limits
    const path = await realpath(given).catch(() => null)
    if (path === null) throw noFile()
    // Without waiting: a pipe would hold the call until someone writes into it.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      throw ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? '')
        ? noFile()
        : refused('The engine can not read this file. Ask the user to check its permissions.')
    })
    try {
      const facts = await handle.stat({ bigint: true })
      // The logins are in there.
      for (const folder of [dataDir, ...(await linkedProfiles(dataDir))]) if (await isInside(path, folder)) throw refused(IN_DATA_FOLDER)
      if (!facts.isFile()) throw refused('The path is not a file. Send the path of one file.')
      // Another name can be one in the data folder. Nothing tells where the other names are.
      if (facts.nlink > 1n) throw refused('The file has more than one name on the disk (hard links). Make a copy of it and upload the copy.')
      if (facts.size > maxBytes) {
        throw refused(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB. Choose a smaller one.`)
      }
      // The path can have led somewhere else when it was opened. What is open now can't change any more.
      if (await holdsFile(dataDir, facts, limits, step)) throw refused(IN_DATA_FOLDER)
      const file = new UploadFile(given, path, handle, facts)
      // Also refuses a file that the engine has removed from its folder meanwhile.
      if (!(await file.isSame())) throw refused('The file changed while it was checked. Try again.')
      return file
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  /** Whether this is still the file with the path of the call and nobody has changed it. */
  async isSame(): Promise<boolean> {
    const [now, named, path] = await Promise.all([
      this.#handle.stat({ bigint: true }),
      lstat(this.path, { bigint: true }).catch(() => null),
      realpath(this.#given).catch(() => null),
    ])
    return path === this.path && named?.dev === now.dev && named.ino === now.ino && FACTS.every((fact) => now[fact] === this.#facts[fact])
  }

  /** Writes what was opened to the path, one piece per step. Returns false when it is not what was checked. */
  async copyTo(path: string, step: Step): Promise<boolean> {
    const target = await open(path, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(COPY_BYTES)
      let copied = 0
      // Also ends in a file that grows all the time.
      while (copied <= this.size) {
        const count = await step(async () => {
          const { bytesRead } = await this.#handle.read(buffer, 0, buffer.length, copied)
          await target.writeFile(buffer.subarray(0, bytesRead))
          return bytesRead
        })
        if (count === 0) break
        copied += count
      }
      // Someone can have written into it meanwhile.
      return copied === this.size && (await this.isSame())
    } finally {
      await target.close()
    }
  }

  async close(): Promise<void> {
    await this.#handle.close()
  }
}

/** The private copies of uploaded files. A page reads its file when it sends it, which can be much later. */
export class UploadCopies {
  readonly #folder: string

  constructor(folder: string) {
    this.#folder = folder
  }

  /** Makes a folder for one copy. */
  async add(): Promise<string> {
    const id = randomLetters(12)
    await mkdir(this.#folder, { recursive: true, mode: 0o700 })
    await mkdir(join(this.#folder, id), { mode: 0o700 })
    return id
  }

  /** The place of the copy. The site gets the name of the file. */
  path(id: string, { path }: UploadFile): string {
    return join(this.#folder, id, basename(path))
  }

  /** Never rejects. */
  async remove(id: string): Promise<void> {
    try {
      await rm(join(this.#folder, id), { recursive: true, force: true })
    } catch (error) {
      log.warn('a copy of an uploaded file was not removed', { copy: id, ...errorFields(error) })
    }
  }
}

/** Where the links lead that lie among the profiles: someone can have moved a profile to another disk. */
async function linkedProfiles(dataDir: string): Promise<string[]> {
  const { profilesDir } = dataPaths(dataDir)
  const entries = (await readdir(profilesDir, { withFileTypes: true }).catch(ignoreGone)) ?? []
  const targets = await Promise.all(entries.filter((entry) => entry.isSymbolicLink()).map(({ name }) => realpath(join(profilesDir, name)).catch(ignoreGone)))
  return targets.filter((target) => target !== null)
}

/** Whether this file is anywhere in the data folder, whatever path has led to it. Follows only the links among the profiles. */
export async function holdsFile(folder: string, { dev, ino }: Pick<Facts, 'dev' | 'ino'>, { uploadCheckMs, uploadCheckEntries }: UploadLimits, step: Step): Promise<boolean> {
  const end = performance.now() + uploadCheckMs
  const folders = [folder]
  const { profilesDir } = dataPaths(folder)
  let entries = 0
  const isIt = async (path: string): Promise<boolean> => {
    const facts = await lstat(path, { bigint: true }).catch(ignoreGone)
    return facts !== null && facts.isFile() && facts.ino === ino && facts.dev === dev
  }
  /** Looks at the next entries. Null when there are no more. */
  const lookOn = async (place: string, list: Dir): Promise<boolean | null> => {
    const files: string[] = []
    while (files.length < CHECKED_AT_ONCE) {
      const entry = await list.read().catch(ignoreGone)
      if (!entry) return (await Promise.all(files.map(isIt))).includes(true) || null
      if (++entries > uploadCheckEntries || performance.now() > end) throw notChecked()
      const path = join(place, entry.name)
      if (entry.isDirectory() || (place === profilesDir && entry.isSymbolicLink())) folders.push(path)
      else if (!entry.isSymbolicLink()) files.push(path)
    }
    return (await Promise.all(files.map(isIt))).includes(true)
  }
  for (let place = folders.pop(); place !== undefined; place = folders.pop()) {
    const [here, list] = [place, await opendir(place, { bufferSize: CHECKED_AT_ONCE }).catch(ignoreGone)]
    if (!list) continue
    let looking: Promise<boolean | null> = Promise.resolve(false)
    try {
      for (let found: boolean | null = false; found !== null; ) {
        found = await step(() => (looking = lookOn(here, list)))
        if (found) return true
      }
    } finally {
      // The call can have ended in the middle of it.
      await looking.catch(() => {})
      await list.close()
    }
  }
  return false
}

/** What the browser removes while the folder is read is not the file that is open. */
function ignoreGone(error: unknown): null {
  if (error instanceof ApiError) throw error
  if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
  log.warn('the data folder could not be read for an upload', errorFields(error))
  throw notChecked()
}

function notChecked(): ApiError {
  return refused('The engine could not check whether the file is in its data folder, so it was not uploaded. Try again later or ask the user to upload the file.')
}

function noFile(): ApiError {
  return refused('There is no file at this path. Check the path and try again.')
}

function refused(message: string): ApiError {
  return new ApiError('bad_request', message)
}
