import type { Frame } from 'patchright'

/** Tells whether the engine has put its guard into this frame from here on and has not taken it out again. */
export function watchGuard(frame: Frame): () => boolean {
  const evaluate = frame.evaluate.bind(frame) as (work: unknown, argument?: unknown) => Promise<unknown>
  let isIn = false
  frame.evaluate = (async (work: unknown, argument?: unknown) => {
    const answer = await evaluate(work, argument)
    const name: unknown = Array.isArray(argument) ? argument[1] : undefined
    if (name === 'arm') isIn = true
    else if (name === 'disarm') isIn = false
    return answer
  }) as Frame['evaluate']
  return () => isIn
}
