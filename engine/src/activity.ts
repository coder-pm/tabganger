import { chmodSync, constants, existsSync, lstatSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { open, rename } from 'node:fs/promises'
import type { Action } from './actions.ts'
import type { ChallengeKind } from './challenge.ts'
import { errorFields } from './errors.ts'
import { log } from './log.ts'
import type { DataPaths } from './paths.ts'
import type { ApprovalRequest } from './protocol.ts'
import { within } from './time.ts'

const MODE = 0o600
const STOP_LIMIT_MS = 1_500
/** So many lines may wait for the disk. */
const MAX_WAITING = 10_000
/** Enough for the last lines that are shown. */
const TAIL_BYTES = 64 * 1024

export type ActivityAction =
  | 'tab.open'
  | 'tab.close'
  | 'navigate'
  | 'content'
  | `action.${Action['type']}`
  | 'form.fill'
  | 'form.submit'
  | 'capture'
  | 'approval.asked'
  | 'approval.allowed'
  | 'approval.denied'
  | 'challenge.seen'
  | 'challenge.cleared'
  | 'profile.create'
  | 'profile.rename'
  | 'profile.delete'
  | 'browser.open'

/** Why the engine has closed a tab by itself. */
export type CloseReason = 'idle' | 'error' | 'capture' | 'challenge' | 'too_many_tabs' | 'opener_closed' | 'profile_closed'

/**
 * One line of the log. What was typed, selectors, refs, file paths, titles, texts of a page and messages
 * of errors have no place in it.
 */
export interface ActivityEntry {
  profileId: string
  /** The name of the profile at that moment. */
  profile: string
  action: ActivityAction
  /** Made with loggedAddress. */
  url?: string | undefined
  tabId?: string | undefined
  /** `ok` or the error code of the API. */
  outcome: string
  /** For approvals. `post` is a question of the kind `submit` about a press that sends no form by itself. */
  kind?: ApprovalRequest['kind'] | 'post'
  challenge?: ChallengeKind
  reason?: CloseReason
}

/** The file in which the user can read what was done. */
export class ActivityLog {
  readonly #file: string
  readonly #oldFile: string
  readonly #maxBytes: number
  /** The last write. Never rejects. */
  #queue: Promise<void> = Promise.resolve()
  /** The number of lines in the queue. */
  #waiting = 0
  /** What has been reported and has not been right again since. */
  #hasFailed = false
  #isStuck = false
  #isFull = false
  #isOver = false

  constructor({ activityFile, oldActivityFile }: Pick<DataPaths, 'activityFile' | 'oldActivityFile'>, maxBytes: number) {
    this.#file = activityFile
    this.#oldFile = oldActivityFile
    this.#maxBytes = maxBytes
  }

  /**
   * Looks at the files of an earlier run: takes away what others may do with them and ends a half line.
   * Without a regular file in its place there is no log. Never fails.
   */
  start(): void {
    try {
      if (lstatSync(this.#file, { throwIfNoEntry: false })?.isFile() === false) {
        log.warn('the activity log can not be written, because something that is not a file has its name')
        this.#isOver = true
        return
      }
    } catch {
      // The first line will tell.
    }
    for (const file of [this.#file, this.#oldFile]) {
      try {
        const facts = lstatSync(file, { throwIfNoEntry: false })
        if (facts?.isFile() && (facts.mode & 0o777) !== MODE) chmodSync(file, MODE)
      } catch (error) {
        log.warn('the permissions of the activity log were not changed', errorFields(error))
      }
    }
    if (existsSync(this.#file)) this.#enqueue('')
  }

  /** Never fails and never waits. */
  add({ profileId, profile, action, url, tabId, outcome, ...extra }: ActivityEntry): void {
    if (this.#isOver) return
    // JSON leaves out the fields that are undefined.
    this.#enqueue(`${JSON.stringify({ time: new Date().toISOString(), profileId, profile, action, url, tabId, outcome, ...extra })}\n`)
  }

  /** Takes no more lines and resolves when the last one is written or after a short time. */
  async stop(): Promise<void> {
    this.#isOver = true
    if (!(await within(this.#queue, STOP_LIMIT_MS))) log.warn('the last lines of the activity log were not written in time')
  }

  #enqueue(line: string): void {
    if (this.#waiting >= MAX_WAITING) {
      if (!this.#isFull) log.warn('the activity log is too slow, so new lines are left out')
      this.#isFull = true
      return
    }
    this.#waiting++
    this.#queue = this.#queue.then(async () => {
      try {
        await this.#write(line)
        this.#hasFailed = false
      } catch (error) {
        if (!this.#hasFailed) log.warn('the activity log can not be written', errorFields(error))
        this.#hasFailed = true
      }
      if (--this.#waiting === 0) this.#isFull = false
    })
  }

  async #write(line: string): Promise<void> {
    let file = await this.#open()
    try {
      let { size } = await file.stat()
      if (line !== '' && size > this.#maxBytes && (await this.#putAside())) {
        await file.close()
        file = await this.#open()
        size = (await file.stat()).size
      }
      // The disk can have been full in the middle of a line.
      const isWhole = size === 0 || (await file.read(Buffer.alloc(1), 0, 1, size - 1)).buffer.toString() === '\n'
      const text = isWhole ? line : `\n${line}`
      if (text !== '') await file.appendFile(text)
    } finally {
      await file.close()
    }
  }

  /** Returns false when the file has to stay. The lines then go on in it. */
  async #putAside(): Promise<boolean> {
    try {
      await rename(this.#file, this.#oldFile)
      this.#isStuck = false
      return true
    } catch (error) {
      if (!this.#isStuck) log.warn('the activity log is full and was not put aside, so it goes on in the same file', errorFields(error))
      this.#isStuck = true
      return false
    }
  }

  #open(): Promise<FileHandle> {
    return openRegular(this.#file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT)
  }
}

/** The last lines of a log, none when it is missing or empty. Fails for everything but a regular file. */
export async function lastLines(path: string, most: number): Promise<string[]> {
  let file: FileHandle
  try {
    file = await openRegular(path, constants.O_RDONLY)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  try {
    const { size } = await file.stat()
    const length = Math.min(size, TAIL_BYTES)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length)
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    // The first one begins somewhere in its middle.
    if (size > length) lines.shift()
    return lines.filter((line) => line !== '').slice(-most)
  } finally {
    await file.close()
  }
}

/** Fails for everything but a regular file. Without waiting, because a pipe would hold it for good. */
async function openRegular(path: string, flags: number): Promise<FileHandle> {
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, MODE)
  if ((await file.stat()).isFile()) return file
  await file.close()
  throw new Error('not a file')
}
