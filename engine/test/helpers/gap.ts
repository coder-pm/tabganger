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
