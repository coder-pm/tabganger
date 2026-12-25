import type { Action } from './action-schema.ts'
import type { Visible } from './page-text.ts'
import { placeLines, textLines } from './page-text.ts'
import type { ActionResult } from './shapes.ts'

/** What the actions did that were done: `own` in the server's words and `page` with all that a page chose. */
export function actionLines(results: ActionResult[], actions: Action[], visible: Visible): { own: string[]; page: string[] } {
  const own = results.map((one, n) => `Action ${n + 1}, ${actions[n]?.type}: ${outcome(one, visible)}.`)
  const opened = results.flatMap(({ openedTabs }) => openedTabs)
  // The agent has to know them to close them.
  if (opened.length > 0) own.push(`Opened tabs: ${opened.map(({ id }) => id).join(', ')}`)
  const page = [
    ...results.flatMap(({ dialogs, downloads }, n) => [
      ...textLines(`Dialog of action ${n + 1}`, dialogs.map(({ message }) => message), visible),
      ...textLines(`Download of action ${n + 1}`, downloads, visible),
    ]),
    ...opened.flatMap((one) => placeLines(one, visible, ` of tab ${one.id}`)),
  ]
  return { own, page }
}

function outcome({ submitted, differs, dialogs, downloads }: ActionResult, visible: Visible): string {
  const facts = [
    submitted ? 'submitted a form' : '',
    differs === undefined ? '' : `the field does not hold what was typed (differs: ${visible(differs)})`,
    counted(dialogs.length, 'dialog'),
    counted(downloads.length, 'download'),
  ].filter((fact) => fact !== '')
  return facts.length === 0 ? 'done' : facts.join(', ')
}

function counted(count: number, what: string): string {
  return count === 0 ? '' : `${count} ${what}${count === 1 ? '' : 's'}`
}
