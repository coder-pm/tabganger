import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorFields } from './errors.ts'
import { log } from './log.ts'

const RETRY_MS = 100
const SQLITE_BUSY = 5

/**
 * One engine per data folder.
 *
 * The lock is an open exclusive transaction on a SQLite file. The kernel frees it when the process
 * ends, also after a crash or a power cut, so a stale lock can't exist. The process id is stored
 * next to it for the error message only.
 */
export class DataLock {
  readonly #db: DatabaseSync
  readonly #pidFile: string

  private constructor(db: DatabaseSync, pidFile: string) {
    this.#db = db
    this.#pidFile = pidFile
  }

  /** Returns null when another process still holds the lock after `waitMs`. `onWait` is called once, when it is not free at first. */
  static async acquire(
    lockFile: string,
    pidFile: string,
    waitMs: number,
    signal?: AbortSignal,
    onWait?: () => void,
  ): Promise<DataLock | null> {
    const deadline = Date.now() + waitMs
    for (let isFirst = true; ; isFirst = false) {
      const db = tryLock(lockFile)
      if (db) {
        writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })
        return new DataLock(db, pidFile)
      }
      if (Date.now() >= deadline) return null
      if (isFirst) onWait?.()
      await sleep(RETRY_MS, undefined, { signal })
    }
  }

  release(): void {
    try {
      rmSync(this.#pidFile, { force: true })
    } catch (error) {
      // The file is there for messages only. The lock itself must still be freed.
      log.warn('engine.pid was not removed', errorFields(error))
    }
    this.#db.close()
  }
}

export function readOwnerPid(pidFile: string): number | null {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8'))
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function tryLock(lockFile: string): DatabaseSync | null {
  const db = new DatabaseSync(lockFile)
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE')
    db.exec('BEGIN EXCLUSIVE')
    return db
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return null
    throw error
  }
}
