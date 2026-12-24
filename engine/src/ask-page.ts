import type { Page } from 'patchright'

const TRIES = 3

/**
 * Evaluates an expression in the page as it is now. It runs apart from the scripts of the page,
 * which can neither see nor change it.
 */
export async function askPage<T>(page: Page, expression: string): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await page.evaluate<T>(expression)
    } catch (error) {
      // A page that changes at this moment drops the question, so it is asked again.
      if (n === TRIES || page.isClosed()) throw error
    }
  }
}
