import type { Frame, Page } from 'patchright'
import { askPage } from './ask-page.ts'
import { cut } from './cut.ts'
import { hiding } from './hide.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import { callPage } from './page-call.ts'
import type { Field } from './secrets.ts'
import { hideSecrets, isSecret, secretTexts, secretValues } from './secrets.ts'
import type { PageElement, SnapshotNode } from './snapshot.ts'
import { elementsOf, leaveOutFrames, snapshotText } from './snapshot.ts'
import { within } from './time.ts'

/** How long a frame other than the main one may take to answer. */
const FRAME_LIMIT_MS = 2_000
const TRIES = 3

export interface PageContent {
  url: string
  title: string
  text: string
  /** The text goes on after its end here. */
  truncated: boolean
  snapshot: string
  elements: PageElement[]
}

/** Reads the page. The refs in it are valid until the page changes or is read again. */
export async function readContent(page: Page, step: Step, { textLength }: Limits): Promise<PageContent> {
  const moved = new Set<Frame>()
  const note = (frame: Frame): void => void moved.add(frame)
  page.on('framenavigated', note)
  try {
    const before = await step(() => fieldsOf(page))
    const nodes = (await step(() => page.ariaSnapshotJSON({ mode: 'ai', timeout: 0 }))) as SnapshotNode[]
    // Longer than what is shown, so that a secret at the end is there as a whole.
    const spare = secretTexts([...before.values()].flat()).reduce((most, { length }) => Math.max(most, length), 0)
    const read = textLength + spare
    const facts = `({ title: String(document.title), text: (document.body?.innerText ?? '').slice(0, ${read + 1}) })`
    const { title, text } = await step(() => askPage<{ title: string; text: string }>(page, facts))
    const after = await step(() => fieldsOf(page))

    // Between the two answers a frame can have got another page, whose secrets only one of them has.
    const isSeen = (frame: Frame): boolean => (moved.has(frame) ? before.has(frame) && after.has(frame) : before.has(frame) || after.has(frame))
    if (!isSeen(page.mainFrame())) throw new Error('the page did not say which fields it has')
    const seen = await step(() => refsOf(page.frames().filter((frame) => frame !== page.mainFrame() && isSeen(frame))))
    // The fields of a frame that is left out are not in the snapshot. Their values can be elsewhere.
    const known = (found: Map<Frame, Field[]>): Field[] =>
      [...found].flatMap(([frame, fields]) => (isSeen(frame) ? fields : fields.map((field) => ({ ...field, rendered: false }))))
    const [first, last] = [known(before), known(after)]
    const shown = hideSecrets(leaveOutFrames(nodes, seen), last, first)
    const clean = hiding(secretTexts([...first, ...last])).hideInLines(text)
    const isCut = text.length > read
    const whole = isCut ? clean.slice(0, Math.max(0, clean.length - spare)) : clean
    return {
      url: page.url(),
      title: hiding(secretValues([...first, ...last])).hide(title),
      text: cut(whole, textLength),
      truncated: isCut || whole.length > textLength,
      snapshot: snapshotText(shown),
      elements: elementsOf(shown),
    }
  } finally {
    page.off('framenavigated', note)
  }
}

/** Makes every frame remember which of its elements are password fields now. */
export async function rememberPasswords(page: Page): Promise<void> {
  await askFrames(page, (frame) => callPage(frame, 'remember'))
}

/** Whether a frame that answers has a secret field. A selector can't reach the others, because it looks only in the main one. */
export async function hasSecretField(page: Page): Promise<boolean> {
  const found = await fieldsOf(page)
  if (!found.has(page.mainFrame())) throw new Error('the page did not say which fields it has')
  return [...found.values()].flat().some(isSecret)
}

function fieldsOf(page: Page): Promise<Map<Frame, Field[]>> {
  return askFrames(page, (frame) => callPage(frame, 'fields'))
}

/**
 * The answers of the frames. One that goes away or takes too long has none. The main frame is waited for
 * and asked again when it changes at that moment.
 */
async function askFrames<T>(page: Page, ask: (frame: Frame) => Promise<T>): Promise<Map<Frame, T>> {
  const answers = new Map<Frame, T>()
  await Promise.all(
    page.frames().map(async (frame) => {
      const isMain = frame === page.mainFrame()
      let isLate = false
      for (let n = 0; n < TRIES && !isLate && !answers.has(frame); n++) {
        const asking = ask(frame).then((answer) => {
          if (!isLate) answers.set(frame, answer)
        })
        await (isMain ? asking : within(asking, FRAME_LIMIT_MS)).catch(() => {})
        if (!isMain) isLate = true
      }
    }),
  )
  return answers
}

/** The refs of the elements that these frames are in. */
async function refsOf(frames: Frame[]): Promise<Set<string>> {
  const refs = new Set<string>()
  await Promise.all(
    frames.map(async (frame) => {
      const finding = frame.frameElement().then(async (element) => {
        const ref = await element.evaluate((node: { _ariaRef?: { ref: string } }) => node._ariaRef?.ref)
        if (ref !== undefined) refs.add(ref)
        await element.dispose()
      })
      // Without its ref the frame is left out.
      await within(finding, FRAME_LIMIT_MS).catch(() => {})
    }),
  )
  return refs
}
