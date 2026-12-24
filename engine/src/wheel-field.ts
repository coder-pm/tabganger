import type { Frame, Page } from 'patchright'
import type { Box } from './human.ts'
import type { Step } from './jobs.ts'
import { callPage, findInPage } from './page-call.ts'

/** Where the field with the focus is, when turning the wheel over it would change its value. */
export async function wheelField(page: Page, step: Step): Promise<Box | null> {
  let [frame, x, y] = [page.mainFrame(), 0, 0]
  for (;;) {
    const field = await step(() => callPage(frame, 'wheelField'))
    if (!field) return null
    const { isFrame, left, top, right, bottom } = field
    if (!isFrame) return { left: x + left, top: y + top, right: x + right, bottom: y + bottom }
    const inner = await innerFrame(frame, step)
    if (!inner) return null
    ;[frame, x, y] = [inner, x + left, y + top]
  }
}

/** The frame that the page functions have found last in this one. */
export function innerFrame(frame: Frame, step: Step): Promise<Frame | null> {
  return step(async () => {
    const element = await findInPage(frame, 'inner')
    const inner = await element?.contentFrame()
    await element?.dispose()
    return inner ?? null
  })
}
