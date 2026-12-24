import type { Page } from 'patchright'
import { askPage } from './ask-page.ts'
import { cut } from './cut.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import type { Field } from './secrets.ts'
import { hideSecrets } from './secrets.ts'
import type { PageElement, SnapshotNode } from './snapshot.ts'
import { elementsOf, snapshotText } from './snapshot.ts'
import { within } from './time.ts'

/** A frame that does not answer in this time counts as not seen, so its values are left out. */
const FRAME_LIMIT_MS = 2_000

export interface PageContent {
  url: string
  title: string
  text: string
  /** The text goes on after its end here. */
  truncated: boolean
  snapshot: string
  elements: PageElement[]
}

// Patchright keeps the ref of an element on the element, in the world apart from the page's scripts
// in which this runs too. If that ever changes, no field has a ref and no value is shown.
const FIELDS = `(() => {
  const found = []
  const visit = (tree) => {
    for (const element of tree.querySelectorAll('*')) {
      const { ref = null, role } = element._ariaRef ?? {}
      const rendered = element.getClientRects().length > 0
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        const { type, name, id, value } = element
        found.push({ ref, type, autocomplete: element.getAttribute('autocomplete') ?? '', name, id, value, rendered })
      } else if (element instanceof HTMLSelectElement) {
        const { type, name, id, selectedOptions } = element
        const value = [...selectedOptions].map((option) => option.label).join(' ')
        found.push({ ref, type, autocomplete: element.getAttribute('autocomplete') ?? '', name, id, value, rendered })
      } else if (['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider'].includes(role)) {
        found.push({ ref, type: '', autocomplete: '', name: '', id: '', value: '', rendered })
      }
      if (element.shadowRoot) visit(element.shadowRoot)
    }
  }
  visit(document)
  return found
})()`

/** Reads the page. The refs in it are valid until the page changes or is read again. */
export async function readContent(page: Page, step: Step, { textLength }: Limits): Promise<PageContent> {
  const before = await step(() => fieldsOf(page))
  const nodes = (await step(() => page.ariaSnapshotJSON({ mode: 'ai', timeout: 0 }))) as SnapshotNode[]
  const shown = hideSecrets(nodes, await step(() => fieldsOf(page)), before)
  const facts = `({ title: String(document.title), text: (document.body?.innerText ?? '').slice(0, ${textLength + 1}) })`
  const { title, text } = await step(() => askPage<{ title: string; text: string }>(page, facts))
  return {
    url: page.url(),
    title,
    text: cut(text, textLength),
    truncated: text.length > textLength,
    snapshot: snapshotText(shown),
    elements: elementsOf(shown),
  }
}

async function fieldsOf(page: Page): Promise<Field[]> {
  const found = await Promise.all(
    page.frames().map(async (frame) => {
      let fields: Field[] = []
      const reading = frame.evaluate<Field[]>(FIELDS).then((all) => {
        fields = all
      })
      // A frame that goes away was not seen either.
      await within(reading, FRAME_LIMIT_MS).catch(() => {})
      return fields
    }),
  )
  return found.flat()
}
