import type { Action } from './action-schema.ts'
import type { Visible } from './page-text.ts'
import { placeLines, textLines } from './page-text.ts'
import type { ActionResult, Failure } from './shapes.ts'

/**
 * What the actions did that were done: `own` in the server's words and `page` with all that a page chose.
 * `happened` is what the page did after them, so it belongs to the action that failed.
 */
export function actionLines(results: ActionResult[] | undefined, actions: Action[], visible: Visible, happened?: Failure['happened']): { own: string[]; page: string[] } {
  const done = results ?? []
  const all = happened === undefined ? done : [...done, happened]
  // An error without results does not say how many actions were done.
  const of = (n: number): string => (results === undefined ? '' : ` of action ${n + 1}`)
  const own = done.map((one, n) => `Action ${n + 1}, ${actions[n]?.type}: ${outcome(one, visible)}.`)
  const opened = all.flatMap(({ openedTabs }) => openedTabs)
  // The agent has to know them to close them.
  if (opened.length > 0) own.push(`Opened tabs: ${opened.map(({ id }) => id).join(', ')}`)
  const page = [
    ...all.flatMap(({ dialogs, downloads }, n) => [
      ...textLines(`Dialog${of(n)}`, dialogs.map(({ message }) => message), visible),
      ...textLines(`Download${of(n)}`, downloads, visible),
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
