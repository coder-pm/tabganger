import { setTimeout as sleep } from 'node:timers/promises'

/** Resolves to false when the time is up first. A rejection of the work passes through. */
export async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  const timer = new AbortController()
  try {
    return await Promise.race([work.then(() => true), sleep(ms, false, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}
