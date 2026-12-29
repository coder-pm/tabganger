/** Runs the work and returns how long a timer of 10 ms had to wait for its turn at most, in ms. */
export async function longestGap(work: () => Promise<unknown>): Promise<number> {
  let [last, gap] = [performance.now(), 0]
  const look = (): void => {
    const now = performance.now()
    gap = Math.max(gap, now - last)
    last = now
  }
  const timer = setInterval(look, 10)
  try {
    await work()
    look()
  } finally {
    clearInterval(timer)
  }
  return gap
}

/**
 * Runs the work and returns how long this thread computed at most, in ms, before a timer of 10 ms had its turn. Time
 * in which other programs had the processor does not count, so a busy computer changes little.
 */
export async function longestTurn(work: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [process.threadCpuUsage(), 0]
  const look = (): void => {
    const now = process.threadCpuUsage()
    longest = Math.max(longest, (now.user + now.system - last.user - last.system) / 1_000)
    last = now
  }
  const timer = setInterval(look, 10)
  try {
    await work()
    look()
  } finally {
    clearInterval(timer)
  }
  return longest
}
