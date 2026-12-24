import type { Page } from 'patchright'
import { errorFields } from './errors.ts'
import { log } from './log.ts'
import { within } from './time.ts'

const RESTORE_LIMIT_MS = 1_000

/** Waits for a change to the page to be taken back, also after the job has ended. */
export async function restore(page: Page, work: Promise<unknown>): Promise<void> {
  try {
    if (!(await within(work, RESTORE_LIMIT_MS))) log.warn('a page was not restored in time after a capture')
  } catch (error) {
    if (!page.isClosed()) log.warn('a page was not restored after a capture', errorFields(error))
  }
}
