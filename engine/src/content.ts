import type { Frame, Page } from 'patchright'
import { askPage } from './ask-page.ts'
import { isServiceFrame, serviceAround } from './challenge.ts'
import { cut } from './cut.ts'
import { settled } from './frame-moves.ts'
import { FrameWaits } from './frame-waits.ts'
import { Hiding, oneLine } from './hide.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import { callPage } from './page-call.ts'
import type { Field } from './secrets.ts'
import { hideSecrets, isSecret, refsIn, secretTexts, secretValues } from './secrets.ts'
import type { PageDetail, PageElement, SnapshotNode } from './snapshot.ts'
import { Slices } from './slices.ts'
import { addDetails, elementsOf, leaveOutFrames, snapshotText, withFullLinks } from './snapshot.ts'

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

/** Whether the address of a link is relative to its document where it can be, or always a full one. */
export type LinkForm = 'relative' | 'full'

/** The refs that a content has given out and the document that they belong to. */
export interface GivenRefs {
  refs: ReadonlySet<string>
  /** Null when the page did not say. */
  documentId: number | null
}

/** Reads the page. The refs in it are valid until the page changes or is read again. */
export async function readContent(page: Page, step: Step, { textLength }: Limits, links: LinkForm): Promise<{ content: PageContent; given: GivenRefs }> {
  const moved = new Set<Frame>()
  const note = (frame: Frame): void => void moved.add(frame)
  page.on('framenavigated', note)
  const waits = new FrameWaits(page.mainFrame())
  try {
    const before = await step(() => fieldsOf(page, waits))
    // Before the snapshot: if another page comes in between, the refs belong to none.
    const documentId = await step(() => documentOf(page))
    // The browser library asks every frame by itself for the snapshot.
    await step(() => Promise.all(page.frames().map((frame) => waits.answers(frame, settled(frame, isServiceFrame)))))
    const nodes = (await step(() => page.ariaSnapshotJSON({ mode: 'ai', timeout: 0 }))) as SnapshotNode[]
    // Longer than what is shown, so that a secret at the end is there as a whole.
    const spare = secretTexts([...before.values()].flat()).reduce((most, { length }) => Math.max(most, length), 0)
    const read = textLength + spare
    // Read through the prototype, so that no element with such a name can take the place of one.
    const facts = `(() => {
      const [title, body] = ['title', 'body'].map((name) => Reflect.get(Document.prototype, name, document))
      const base = Reflect.get(Node.prototype, 'baseURI', document)
      return { title, base, text: (body?.innerText ?? '').slice(0, ${read + 1}) }
    })()`
    const { title, base, text } = await step(() => askPage<{ title: string; base: string; text: string }>(page, facts))
    // The value of an element and the secrets that are taken out of it are from the same moment.
    const { fields: after, details } = await step(() => readFrames(page, waits, refsIn(nodes)))

    const isSeen = seenIn(before, after, moved)
    if (!isSeen(page.mainFrame())) throw new Error('the page did not say which fields it has')
    const refs = await step(() => refsOf(page.frames().filter((frame) => frame !== page.mainFrame() && isSeen(frame)), waits))
    const closed = await step(() => refsOf(page.frames().filter(serviceAround), waits))
    const detailed = [{ ref: null, details: details.get(page.mainFrame()) ?? [] }, ...[...refs].map(([frame, ref]) => ({ ref, details: details.get(frame) ?? [] }))]
    // The fields of a frame that is left out are not in the snapshot. Their values can be elsewhere.
    const known = (found: Map<Frame, Field[]>): Field[] =>
      [...found].flatMap(([frame, fields]) => (isSeen(frame) ? fields : fields.map((field) => ({ ...field, rendered: false }))))
    const [first, last] = [known(before), known(after)]
    const slices = new Slices(step)
    const detailedNodes = addDetails(leaveOutFrames(nodes, new Set(refs.values()), new Set(closed.values())), detailed)
    // Before the secrets are taken out, because the base can have one in it.
    const shown = await hideSecrets(links === 'full' ? withFullLinks(detailedNodes, base) : detailedNodes, last, first, slices)
    const clean = await new Hiding(secretTexts([...first, ...last]), slices).hideInDrawn(text)
    const isCut = text.length > read
    const whole = isCut ? clean.slice(0, Math.max(0, clean.length - spare)) : clean
    const content = {
      url: page.url(),
      title: await new Hiding(secretValues([...first, ...last]), slices).hide(title),
      text: cut(whole, textLength),
      truncated: isCut || whole.length > textLength,
      snapshot: snapshotText(shown),
      elements: elementsOf(shown),
    }
    return { content, given: { refs: refsIn(shown), documentId } }
  } finally {
    page.off('framenavigated', note)
  }
}

/**
 * What the browser draws in each frame that answers, each in one line. What is in fields and editable
 * elements is left out and the values of secret fields are taken out. Null when the main frame did not say
 * which fields it has.
 */
export async function readDrawn(page: Page, step: Step, waits: FrameWaits): Promise<string[] | null> {
  const moved = new Set<Frame>()
  const note = (frame: Frame): void => void moved.add(frame)
  page.on('framenavigated', note)
  try {
    const before = await step(() => fieldsOf(page, waits))
    const drawn = await step(() => askFrames(page, waits, (frame) => callPage(frame, 'drawn')))
    const after = await step(() => fieldsOf(page, waits))
    const isSeen = seenIn(before, after, moved)
    if (!isSeen(page.mainFrame())) return null
    const hiding = new Hiding(secretTexts([...before.values(), ...after.values()].flat()), new Slices(step))
    const texts: string[] = []
    for (const [frame, text] of drawn) if (isSeen(frame)) texts.push(oneLine(await hiding.hideInDrawn(text)))
    return texts
  } finally {
    page.off('framenavigated', note)
  }
}

/** The number of the document in the main frame. Null while it changes. */
export function documentOf(page: Page): Promise<number | null> {
  return callPage(page.mainFrame(), 'documentId').catch(() => null)
}

/**
 * Tells whether the fields of a frame are known. Between the two answers it can have got another page, whose
 * secrets only one of them has. What is in the check of a service is for the user alone.
 */
function seenIn(before: Map<Frame, Field[]>, after: Map<Frame, Field[]>, moved: Set<Frame>): (frame: Frame) => boolean {
  return (frame) => !serviceAround(frame) && (moved.has(frame) ? before.has(frame) && after.has(frame) : before.has(frame) || after.has(frame))
}

/** Makes every frame remember which of its elements are password fields now. */
export async function rememberPasswords(page: Page, waits: FrameWaits): Promise<void> {
  await askFrames(page, waits, (frame) => callPage(frame, 'remember'))
}

/** Whether a frame that answers has a secret field. A selector can't reach the others, because it looks only in the main one. */
export async function hasSecretField(page: Page, waits: FrameWaits): Promise<boolean> {
  const found = await fieldsOf(page, waits)
  if (!found.has(page.mainFrame())) throw new Error('the page did not say which fields it has')
  return [...found.values()].flat().some(isSecret)
}

function fieldsOf(page: Page, waits: FrameWaits): Promise<Map<Frame, Field[]>> {
  return askFrames(page, waits, (frame) => callPage(frame, 'fields'))
}

/** What `fieldsOf` returns and more about the elements that the snapshot has under these refs. */
async function readFrames(page: Page, waits: FrameWaits, refs: Set<string>): Promise<{ fields: Map<Frame, Field[]>; details: Map<Frame, PageDetail[]> }> {
  const all = [...refs]
  const [own, others] = [all.filter((ref) => !ref.startsWith('f')), all.filter((ref) => ref.startsWith('f'))]
  const answers = await askFrames(page, waits, (frame) => callPage(frame, 'read', frame === page.mainFrame() ? own : others))
  return {
    fields: new Map([...answers].map(([frame, { fields }]) => [frame, fields])),
    details: new Map([...answers].map(([frame, { details }]) => [frame, details])),
  }
}

/**
 * The answers of the frames. One that goes away or takes too long has none. The main frame is waited for
 * and asked again when it changes at that moment.
 */
async function askFrames<T>(page: Page, waits: FrameWaits, ask: (frame: Frame) => Promise<T>): Promise<Map<Frame, T>> {
  const answers = new Map<Frame, T>()
  await Promise.all(
    page.frames().map(async (frame) => {
      const isMain = frame === page.mainFrame()
      let isLate = false
      for (let n = 0; n < TRIES && !isLate && !answers.has(frame); n++) {
        const asking = ask(frame).then((answer) => {
          if (!isLate) answers.set(frame, answer)
        })
        await waits.answers(frame, asking).catch(() => {})
        if (!isMain) isLate = true
      }
    }),
  )
  return answers
}

/** The refs of the elements that these frames are in. */
async function refsOf(frames: Frame[], waits: FrameWaits): Promise<Map<Frame, string>> {
  const refs = new Map<Frame, string>()
  await Promise.all(
    frames.map(async (frame) => {
      const finding = frame.frameElement().then(async (element) => {
        const ref = await element.evaluate((node: { _ariaRef?: { ref: string } }) => node._ariaRef?.ref)
        if (ref !== undefined) refs.set(frame, ref)
        await element.dispose()
      })
      // Without its ref the frame is left out.
      await waits.answers(frame, finding).catch(() => {})
    }),
  )
  return refs
}
