import type { ElementHandle, Frame } from 'patchright'
import { isOfService } from './challenge.ts'
import { settled } from './frame-moves.ts'
import type { PageTools } from './page-tools.ts'
import { PAGE_TOOLS, TOOLS_KEY } from './page-tools.ts'

const TRIES = 3
/** The error when the page was another one at each try. */
export const PAGE_KEEPS_CHANGING = 'the page changes all the time'

type Name = keyof PageTools
type Result<N extends Name> = Awaited<ReturnType<PageTools[N]>>

type World = Record<symbol, Record<string, (...args: unknown[]) => unknown> | undefined>

/** Puts the functions into the page of the frame if they are not there. */
export async function install(frame: Frame): Promise<void> {
  await settled(frame, isOfService)
  await frame.evaluate(PAGE_TOOLS)
}

/** Calls one of the functions in the frame. No handle to the page is left behind. */
export async function callPage<N extends Name>(frame: Frame, name: N, ...args: Parameters<PageTools[N]>): Promise<Result<N>> {
  for (let n = 0; n < TRIES; n++) {
    await settled(frame, isOfService)
    const answer = await frame.evaluate(
      async ([key, name, args]) => {
        const tools = (globalThis as unknown as World)[Symbol.for(key)]
        return tools ? { value: await tools[name]?.(...args) } : null
      },
      [TOOLS_KEY, name, args] as [string, string, unknown[]],
    )
    if (answer) return answer.value as Result<N>
    await install(frame)
  }
  throw new Error(PAGE_KEEPS_CHANGING)
}

/** Calls one of the functions if the page has them. Puts nothing into it. Resolves to undefined when they are not there. */
export async function callIfThere<N extends Name>(frame: Frame, name: N, ...args: Parameters<PageTools[N]>): Promise<Result<N> | undefined> {
  await settled(frame, isOfService)
  const answer = await frame.evaluate(([key, name, args]) => (globalThis as unknown as World)[Symbol.for(key)]?.[name]?.(...args), [TOOLS_KEY, name, args] as [string, string, unknown[]])
  return answer as Result<N> | undefined
}

/** Calls a function that returns an element. The caller has to give the handle back. */
export async function findInPage(frame: Frame, name: 'inner' | 'defaultButton', ...args: unknown[]): Promise<ElementHandle | null> {
  await install(frame)
  const found = await frame.evaluateHandle(
    ([key, name, args]) => (globalThis as unknown as World)[Symbol.for(key)]?.[name]?.(...args),
    [TOOLS_KEY, name, args] as [string, string, unknown[]],
  )
  const element = found.asElement() as ElementHandle | null
  if (!element) await found.dispose()
  return element
}
