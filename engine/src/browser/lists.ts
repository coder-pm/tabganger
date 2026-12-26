/**
 * Takes away the open lists of `select` elements. On macOS such a list is a menu of the system and the
 * browser closes no tab while one is open, whichever tab it belongs to.
 */
import type { BrowserContext, Frame } from 'patchright'
import { within } from '../time.ts'

const FRAME_LIMIT_MS = 1_000

/**
 * Runs in the page and returns how many lists it took away. A list that the page opened leaves the focus
 * where it was and only goes when its select loses the focus, so each select gets the focus first.
 */
const CLOSE_LISTS = `(() => {
  const active = (tree) => Reflect.get((tree === document ? Document : ShadowRoot).prototype, 'activeElement', tree)
  const shadowOf = (element) => Reflect.get(Element.prototype, 'shadowRoot', element)
  const focus = (element) => HTMLElement.prototype.focus.call(element)
  let focused = active(document)
  while (focused && shadowOf(focused) && active(shadowOf(focused))) focused = active(shadowOf(focused))
  const selects = new Set(focused instanceof HTMLSelectElement ? [focused] : [])
  let isOpen = () => true
  try {
    for (const select of Document.prototype.querySelectorAll.call(document, 'select:open')) selects.add(select)
    isOpen = (select) => Element.prototype.matches.call(select, ':open')
  } catch {
    // The browser does not know :open. The select with the focus is all that can be found.
  }
  let count = 0
  for (const select of selects) {
    if (isOpen(select)) count++
    const before = active(document)
    focus(select)
    HTMLElement.prototype.blur.call(select)
    if (before instanceof HTMLElement && before !== select && Reflect.get(Node.prototype, 'isConnected', before)) focus(before)
  }
  return count
})()`

/** Returns how many lists were taken away. Never rejects: a frame that hangs or is gone counts as one without a list. */
export async function closeLists(context: BrowserContext): Promise<number> {
  const counts = await Promise.all(context.pages().flatMap((page) => page.frames()).map(closeListsIn))
  return counts.reduce((sum, count) => sum + count, 0)
}

async function closeListsIn(frame: Frame): Promise<number> {
  let count = 0
  try {
    await within(frame.evaluate<number>(CLOSE_LISTS).then((closed) => (count = closed)), FRAME_LIMIT_MS)
  } catch {
    // The frame is gone and its list with it.
  }
  return count
}

/** Closes something and frees the way when that takes longer than a look. Returns whether the close ended within the limit. */
export async function closeOrFree(
  close: () => Promise<unknown>,
  free: () => Promise<unknown>,
  { lookMs, limitMs }: { lookMs: number; limitMs: number },
): Promise<boolean> {
  const end = performance.now() + limitMs
  const closing = close()
  if (await within(closing, lookMs)) return true
  await free()
  return within(closing, Math.max(0, end - performance.now()))
}
