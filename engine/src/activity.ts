import { chmodSync, constants, lstatSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { open, rename } from 'node:fs/promises'
import type { Action } from './actions.ts'
import type { ChallengeKind } from './challenge.ts'
import { errorFields } from './errors.ts'
import { log } from './log.ts'
import type { DataPaths } from './paths.ts'
import type { ApprovalRequest } from './protocol.ts'

const MODE = 0o600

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
export type CloseReason = 'idle' | 'error' | 'capture' | 'challenge'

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
  /** For approvals. */
  kind?: ApprovalRequest['kind']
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
  #hasFailed = false
  #isOver = false

  constructor({ activityFile, oldActivityFile }: Pick<DataPaths, 'activityFile' | 'oldActivityFile'>, maxBytes: number) {
    this.#file = activityFile
    this.#oldFile = oldActivityFile
    this.#maxBytes = maxBytes
  }

  /** Takes away what others may do with the files of an earlier run. Never fails. */
  protect(): void {
    for (const file of [this.#file, this.#oldFile]) {
      try {
        const facts = lstatSync(file, { throwIfNoEntry: false })
        if (facts?.isFile() && (facts.mode & 0o777) !== MODE) chmodSync(file, MODE)
      } catch (error) {
        log.warn('the permissions of the activity log were not changed', errorFields(error))
      }
    }
  }

  /** Never fails and never waits. */
  add({ profileId, profile, action, url, tabId, outcome, ...extra }: ActivityEntry): void {
    if (this.#isOver) return
    // JSON leaves out the fields that are undefined.
    const line = `${JSON.stringify({ time: new Date().toISOString(), profileId, profile, action, url, tabId, outcome, ...extra })}\n`
    this.#queue = this.#queue.then(async () => {
      try {
        await this.#write(line)
        this.#hasFailed = false
      } catch (error) {
        if (!this.#hasFailed) log.warn('the activity log can not be written', errorFields(error))
        this.#hasFailed = true
      }
    })
  }

  /** Takes no more lines and resolves when the last one is written. */
  stop(): Promise<void> {
    this.#isOver = true
    return this.#queue
  }

  async #write(line: string): Promise<void> {
    let file = await this.#open()
    try {
      if ((await file.stat()).size > this.#maxBytes) {
        await file.close()
        await rename(this.#file, this.#oldFile)
        file = await this.#open()
      }
      await file.appendFile(line)
    } finally {
      await file.close()
    }
  }

  #open(): Promise<FileHandle> {
    return open(this.#file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, MODE)
  }
}
