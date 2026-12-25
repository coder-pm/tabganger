import assert from 'node:assert/strict'
import type { ApprovalRequest } from '../../src/protocol.ts'
import type { SubmitSummary, SummaryField } from '../../src/submit-summary.ts'
import { given } from '../site/server.ts'
import type { Acting } from './acting.ts'

export const click = (selector: string): object => ({ type: 'click', selector })
export const type = (selector: string, text: string): object => ({ type: 'type', selector, text })
export const press = (key: string): object => ({ type: 'press', key })
export const summaryOf = (question: ApprovalRequest): SubmitSummary => question.summary as unknown as SubmitSummary
export const brief = ({ value, byAgent, gone, taken, masked }: SummaryField): object => ({ value, ...(byAgent && { byAgent }), ...(gone && { gone }), ...(taken && { taken }), ...(masked && { masked }) })
export const bodies = (acting: Acting): string[] => acting.site.posts.map(({ body }) => body)

/** A page with functions to post a text. */
export const page = (html: string, script = ''): string =>
  given(`${html}<script>const by = (id) => document.getElementById(id); const post = (text) => fetch('/sent', { method: 'POST', body: text });${script}</script>`)

/** Runs the actions and answers each question. Returns what each one showed. */
export async function run(acting: Acting, actions: object[], answers: boolean[] = [], status = 200): Promise<SubmitSummary[]> {
  const before = acting.questions.length
  const call = acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions } })
  for (const [n, allow] of answers.entries()) await acting.answer(await acting.question(before + n), allow)
  const { status: got, body } = await call
  assert.equal(got, status, JSON.stringify(body))
  assert.equal(acting.questions.length, before + answers.length)
  return acting.questions.slice(before).map(summaryOf)
}
