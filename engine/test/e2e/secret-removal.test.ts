import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { longestTurn } from '../helpers/gap.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const PAGE = given(`<form id="f" method="post" action="/posted"><button id="send">Send</button></form>`)
/** In the page: as many password fields, each with another value, and as many links with long addresses. */
const secrets = (count: number): string => `Array.from({ length: ${count} }, (_, n) => '<input type="password" value="aaaaaaaa' + String(n).padStart(6, '0') + '">').join('')`
const links = (count: number, length: number): string => `Array.from({ length: ${count} }, (_, n) => '<a href="/?n=' + n + '&q=%20' + 'a'.repeat(${length}) + '">Link ' + n + '</a>').join(' ')`
const add = (html: string): string => `document.getElementById('f').insertAdjacentHTML('afterbegin', ${html})`

test('a page with thousands of secrets and links does not hold up the engine', async (t) => {
  const acting = await startActing(t)
  // The browser library takes one large answer of the page in one piece. With 10,000 fields that is most of the
  // turn and nothing that the engine could cut, so the limit for it is wider. The values of 500 fields are
  // taken out one by one, which is the work that has to be cut into slices.
  for (const [fields, linked, limit] of [[10_000, 3_000, 1_000], [500, 3_000, 500]] as const) {
    await t.test(`${fields} fields and ${linked} links`, async (t) => {
      const page = await acting.open(PAGE)
      await page.evaluate(add(`${secrets(fields)} + ${links(linked, 1000)}`))
      let answer = { status: 0, body: undefined as unknown }
      const begin = performance.now()
      const turn = await longestTurn(async () => {
        answer = await acting.agent.call('GET', `/tabs/${acting.tabId}/content`)
      })
      t.diagnostic(`content: ${Math.round(performance.now() - begin)} ms, longest turn ${Math.round(turn)} ms, status ${answer.status}`)
      assert.equal(answer.status, 200)
      const { snapshot } = answer.body as { snapshot: string }
      assert.doesNotMatch(snapshot, /a{8}0000/)
      assert.equal(/- note: .*500/.test(snapshot), fields > 500)
      assert.equal(snapshot.includes('/url:'), fields <= 500)
      assert.ok(turn < limit, `${turn} ms`)
    })
  }
})

test('the removal of secrets ends with the time of the call', async (t) => {
  // The removal begins when the page has given its last answer. On a slow computer the time of the call can be over
  // before that. Then the next try has more of it.
  let hasBegun = false
  let turn = 0
  for (let actionMs = 2_500; !hasBegun && actionMs <= 40_000; actionMs *= 2) {
    const acting = await startActing(t, { actionMs })
    const page = await acting.open(PAGE)
    await page.evaluate(add(`${secrets(500)} + ${links(5000, 6000)}`))
    const main = page.mainFrame()
    const evaluate = main.evaluate.bind(main) as (work: unknown, argument?: unknown) => Promise<unknown>
    let readAt = Infinity
    main.evaluate = (async (work: unknown, argument?: unknown) => {
      const answer = await evaluate(work, argument)
      if (Array.isArray(argument) && argument[1] === 'read') readAt = performance.now()
      return answer
    }) as typeof main.evaluate
    const begin = performance.now()
    turn = await longestTurn(() => acting.agent.fails(504, 'timeout', 'GET', `/tabs/${acting.tabId}/content`))
    const tookMs = performance.now() - begin
    hasBegun = readAt - begin < actionMs
    t.diagnostic(`${actionMs} ms: read after ${Math.round(readAt - begin)} ms, ended after ${Math.round(tookMs)} ms, longest turn ${Math.round(turn)} ms`)
    assert.ok(tookMs < actionMs + 6_500, `${tookMs} ms`)
  }
  assert.ok(hasBegun, 'the page never answered in time')
  // Most of the turn is the answer of the page, which the browser library takes in one piece. A slow computer
  // needs longer for it.
  assert.ok(turn < 500, `${turn} ms`)
})

test('a question about a form with thousands of secrets does not hold up the engine and shows none', async (t) => {
  const acting = await startActing(t)
  // A busy computer needs more than a minute to read so many fields.
  const timeoutMs = 120_000
  for (const [n, count] of [10_000, 400].entries()) {
    await t.test(`${count} secrets`, async (t) => {
      const page = await acting.open(PAGE)
      await page.evaluate(add(`Array.from({ length: 500 }, (_, n) => '<input name="t' + n + '" value="' + 'a'.repeat(9000) + 'aaaaaaaa000007">').join('') + ${secrets(count)}`))
      const denied = acting.fails(403, 'approval_denied', [click('#send')], { timeoutMs })
      let question = acting.questions[n]
      const turn = await longestTurn(async () => {
        question = await waitFor('a question', () => acting.questions[n], timeoutMs)
      })
      t.diagnostic(`longest turn ${Math.round(turn)} ms`)
      assert.ok(question)
      await acting.answer(question, false)
      await denied
      const { fields, target, cut } = question.summary as { fields: Array<{ masked: boolean; value: string | null }>; target: string; cut?: boolean }
      assert.doesNotMatch(JSON.stringify(question.summary), /a0000/)
      assert.equal(fields.length, 500)
      if (count > 500) {
        assert.ok(fields.every(({ masked }) => masked))
        assert.deepEqual([target, cut], [acting.site.url, true])
      }
      assert.ok(turn < 500, `${turn} ms`)
    })
  }
})

test('the question hides an editable element with a secret name and what secret fields after the 500th hold', async (t) => {
  const acting = await startActing(t)
  const ask = async (html: string, actions: object[]): Promise<Record<string, unknown>> => {
    const asked = acting.questions.length
    await acting.open(given(html))
    const denied = acting.fails(403, 'approval_denied', actions)
    const question = await acting.question(asked)
    await acting.answer(question, false)
    await denied
    return question.summary
  }
  const editable = await ask(`<div id="e" contenteditable aria-label="Password">hunter2secret</div>`, [click('#e'), { type: 'press', key: 'Enter' }])
  assert.deepEqual(editable.fields, [{ ...(editable.fields as object[])[0], label: 'Password', type: 'editable', masked: true, length: 13 }])

  const late = await ask(`<form action="/x?hunter2secret"><script>
      for (let n = 0; n < 500; n++) document.write('<input name="f' + n + '" value="' + (n === 3 ? 'hunter2secret' : n) + '">')
    </script><input type="password" name="p" value="hunter2secret"><button id="send">Go hunter2secret</button></form>`, [click('#send')])
  assert.equal(late.moreFields, 1)
  assert.ok(!JSON.stringify([editable, late]).includes('hunter2'), JSON.stringify(late).slice(0, 500))
  assert.equal((late.fields as Array<{ masked: boolean }>)[3]?.masked, true)
})
