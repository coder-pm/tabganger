import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Job } from '../../src/jobs.ts'
import type { Limits } from '../../src/limits.ts'
import { callPage, install } from '../../src/page-call.ts'
import type { ApprovalRequest } from '../../src/protocol.ts'
import { Presses } from '../../src/presses.ts'
import { lost, STALE, Submits } from '../../src/submits.ts'
import type { Acting, ActionsAnswer } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const click = (selector: string): object => ({ type: 'click', selector })
const wait = (ms: number): object => ({ type: 'wait', ms })
const FORM = `<form id="f" method="post" action="/posted"><input id="t" name="t" value="1"><button id="s" name="act" value="save">Save</button></form>`
const GO = `<button id="go" type="button">Go</button>`
/** Two forms whose answers come into a frame, so that the page stays. */
const TWO = `<form id="f" method="post" action="/posted" target="x"><input id="t" name="t" value="1"><button id="s">Save</button></form>
  <form id="g" method="post" action="/posted" target="x"><input id="u" name="u" value="2"><button id="v">Second</button></form><iframe name="x"></iframe>${GO}`
const scripted = (html: string, script: string): string => given(`${html}<script>const by = (id) => document.getElementById(id);${script}</script>`)
const onGo = (script: string): string => `by('go').onclick = () => { ${script} };`
const BOTH = onGo(`by('f').requestSubmit(); by('g').requestSubmit()`)
const start = (t: TestContext, limits: Partial<Limits> = {}): Promise<Acting> => startActing(t, { submitMs: 500, ...limits })
const firstValue = ({ summary }: ApprovalRequest): string | null | undefined => (summary.fields as Array<{ value: string | null }>)[0]?.value
const bodies = (acting: Acting): string[] => acting.site.posts.map(({ body }) => body)

test('a tab whose page the user is asked about refuses other calls, also one that an action opened', async (t) => {
  const acting = await start(t)
  const popup = given(`<form id="x" method="post" action="/posted"><input name="what" value="harmless"></form>
    <form method="post" action="/posted"><input name="what" value="dangerous"><button id="y">Y</button></form>
    <script>setTimeout(() => document.getElementById('x').requestSubmit(), 500)</script>`)
  await acting.open(given(`<a id="link" href="${popup}" target="_blank">Open</a>`))
  const opener = acting.tabId
  // The new tab asks half a second after it has loaded. The call has to be still open then, also on a slow
  // computer, so it waits far longer than the tab needs.
  const first = acting.act([click('#link'), wait(4_000)])
  const question = await acting.question()
  assert.equal(firstValue(question), 'harmless')
  const other = (await acting.agent.tabs('work')).find(({ id }) => id !== opener)
  assert.ok(other)
  for (const id of [opener, other.id]) {
    for (const [method, path, body] of [
      ['POST', 'actions', { actions: [click('#y')] }],
      ['POST', 'form', { fields: [{ selector: '[name=what]', value: 'x' }] }],
      ['POST', 'navigate', { url: acting.site.url }],
      ['GET', 'content', undefined],
      ['POST', 'capture', { format: 'png' }],
    ] as const) {
      assert.equal((await acting.agent.fails(409, 'approval_pending', method, `/tabs/${id}/${path}`, { body })).tabId, id, path)
    }
  }
  await acting.answer(question, true)
  // On a slow computer the click is still waiting for the new tab when that tab asks. Then the click says it.
  assert.equal((await first).results.filter(({ submitted }) => submitted).length, 1)
  assert.deepEqual([bodies(acting), acting.questions.length], [['what=harmless'], 1])
  // After the answer the tab is free again.
  assert.equal((await acting.agent.call('GET', `/tabs/${other.id}/content`)).status, 200)
})

/**
 * A call whose question is about the page of a tab that it has opened. Another call on that tab waits 5 seconds for the
 * answer, so that a test does not have to hit a fraction of a second.
 */
async function askedAboutOpened(t: TestContext) {
  const acting = await start(t, { pendingMs: 5_000 })
  const popup = scripted(FORM, `setTimeout(() => by('f').requestSubmit(), 500)`)
  await acting.open(given(`<a id="link" href="${popup.replaceAll('&', '&amp;')}" target="_blank">Open</a>`))
  const opener = acting.tabId
  const first = acting.agent.call('POST', `/tabs/${opener}/actions`, { body: { actions: [click('#link'), wait(6_000)] } })
  const question = await acting.question()
  const other = (await acting.agent.tabs('work')).find(({ id }) => id !== opener)
  assert.ok(other)
  return { acting, first, question, path: `/tabs/${other.id}` }
}

test('a call sends nothing when another call takes the tab that it asks about', async (t) => {
  const { acting, first, question, path } = await askedAboutOpened(t)
  const second = acting.agent.call('POST', `${path}/actions`, { body: { actions: [wait(300)] } })
  // The second call has to be waiting when the answer comes, also on a computer that stands still for a second.
  await sleep(1_500)
  await acting.answer(question, true)
  const { status, body } = await first
  assert.equal(status, 409, JSON.stringify(body))
  const { code, message, submitted } = (body as { error: { code: string; message: string; submitted?: true } }).error
  assert.deepEqual([code, message, submitted], ['approval_stale', STALE, undefined])
  assert.equal((await second).status, 200)
  await sleep(300)
  assert.deepEqual([acting.site.posts, acting.questions.length], [[], 1])
})

test('a call that only reads a tab with an open question takes nothing from the call that asked', async (t) => {
  const { acting, first, question, path } = await askedAboutOpened(t)
  const second = acting.agent.call('GET', `${path}/content`)
  // The second call has to be waiting when the answer comes, also on a computer that stands still for a second.
  await sleep(1_500)
  await acting.answer(question, true)
  const { status, body } = await first
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal((body as ActionsAnswer).results.at(-1)?.submitted, true)
  assert.equal((await second).status, 200)
  assert.deepEqual([bodies(acting), acting.questions.length], [['t=1'], 1])
})

test('an answer is only for the question it was given to', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(TWO, ''))
  const frame = (acting.page).mainFrame()
  await install(frame)
  await callPage(frame, 'arm', 1, Date.now() + 60_000)
  const ask = async (id: string): Promise<number> => {
    await frame.evaluate(`document.getElementById('${id}').requestSubmit()`)
    assert.equal(await callPage(frame, 'next'), 'held')
    const question = await callPage(frame, 'question')
    assert.ok(question)
    return question.id
  }
  const first = await ask('f')
  const firstPassed = callPage(frame, 'passed', first)
  const second = await ask('g')
  assert.equal(await firstPassed, false)
  assert.equal(await callPage(frame, 'allow', first), false)
  assert.equal(await callPage(frame, 'release', first), 'stale')
  assert.equal(await callPage(frame, 'allow', second), true)
  // The old number does not end what the new one allows.
  assert.equal(await callPage(frame, 'settle', first), false)
  assert.equal(await callPage(frame, 'hasPassed', first), false)
  assert.equal(await callPage(frame, 'release', first), 'stale')
  assert.equal(await callPage(frame, 'release', second), 'sent')
  await waitFor('the post', () => acting.site.posts.length > 0)
  assert.deepEqual(bodies(acting), ['u=2'])
})

test('a question is over when its call has to let go of the page', async (t) => {
  const acting = await start(t)
  await acting.open(scripted(TWO, ''))
  const page = acting.page
  const job = new Job(new AbortController().signal, 20_000)
  let asked = 0
  const submits = new Submits({
    page,
    asks: true,
    hasWindow: true,
    step: (work) => work(),
    job,
    submitMs: 50,
    leaseMs: 10_000,
    presses: new Presses(0),
    ask: (_summary, _url, _page, signal) => {
      asked++
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
    },
    waitMs: () => 0,
    isLeaving: () => false,
    passChallenge: () => Promise.resolve(false),
  })
  await submits.arm()
  await page.evaluate(`document.getElementById('f').requestSubmit()`)
  const finished = assert.rejects(submits.finish(() => Promise.resolve()), { code: 'approval_stale', message: STALE })
  await waitFor('the question', () => asked === 1)
  await submits.letGo(page)
  await finished
  assert.equal(await submits.hasSent(), false)
  await submits.end()
  assert.deepEqual(acting.site.posts, [])
})

test('a form that the page sends itself after Allow is not sent twice', async (t) => {
  const acting = await start(t)
  const send = `by('f').requestSubmit(by('s'))`
  for (const [what, script] of [
    // Only once: the browser reports the real mouse too when another window opens or closes over this one. The
    // mouse of the engine then comes over the button again, and a second form is a second question.
    ['when the mouse comes over the button', `by('s').addEventListener('mouseenter', () => ${send}, { once: true })`],
    ['and takes the button away', `by('s').onmouseenter = () => { ${send}; by('s').remove() }`],
    ['and covers the button', `by('s').onmouseenter = () => { ${send}; by('s').style.marginLeft = '900px' }`],
    ['when the button goes down', `by('s').onmousedown = () => { ${send}; by('s').type = 'button' }`],
  ] as const) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      await acting.open(scripted(TWO, script))
      const call = acting.act([click('#s')])
      await acting.answer(await acting.question(asked), true)
      assert.deepEqual((await call).results.map(({ submitted }) => submitted), [true])
      await sleep(300)
      assert.deepEqual([bodies(acting).slice(posts), acting.questions.length], [['t=1'], asked + 1])
    })
  }
})

test('an error says when a form had been sent before it', async (t) => {
  const acting = await start(t, { approvalMs: 5_000 })
  const change = `document.getElementById('u').value = 'changed'`
  const cases: Array<[string, string, object[], number, string, ((question: ApprovalRequest, page: { evaluate(script: string): Promise<unknown> }) => Promise<unknown>) | null]> = [
    ['the next form changed', BOTH, [click('#go')], 409, 'approval_stale', async (question, page) => {
      await page.evaluate(change)
      await acting.answer(question, true)
    }],
    ['the next form was denied', BOTH, [click('#go')], 403, 'approval_denied', (question) => acting.answer(question, false)],
    ['nobody answered about the next form', BOTH, [click('#go')], 408, 'approval_timeout', () => Promise.resolve()],
    ['the handler of the first sends the next', `by('f').onsubmit = () => { setTimeout(() => by('g').requestSubmit(), 100) }`, [click('#s')], 409, 'approval_stale', async (question, page) => {
      await page.evaluate(change)
      await acting.answer(question, true)
    }],
    ['the next form is gone', onGo(`by('f').requestSubmit(); by('g').requestSubmit(); by('g').remove()`), [click('#go')], 409, 'approval_stale', null],
    ['a later action finds nothing', '', [click('#s'), click('#none')], 404, 'element_not_found', null],
    ['the time is over', '', [click('#s'), wait(20_000)], 504, 'timeout', null],
  ]
  for (const [what, script, actions, status, code, answer] of cases) {
    await t.test(what, async () => {
      const [asked, posts] = [acting.questions.length, acting.site.posts.length]
      const page = await acting.open(scripted(TWO, script))
      const failure = acting.fails(status, code, actions, { timeoutMs: 10_000 })
      await acting.answer(await acting.question(asked), true)
      if (answer) await answer(await acting.question(asked + 1), page)
      assert.equal((await failure).submitted, true)
      assert.deepEqual(bodies(acting).slice(posts), ['t=1'])
    })
  }
  await t.test('not when nothing was sent', async () => {
    const asked = acting.questions.length
    await acting.open(scripted(TWO, ''))
    const failure = acting.fails(403, 'approval_denied', [click('#s')])
    await acting.answer(await acting.question(asked), false)
    assert.equal((await failure).submitted, undefined)
  })
})

test('an error says that the allowed form was sent when its frame does not answer in time after that', async (t) => {
  const acting = await start(t)
  // The engine waits 2 seconds for the frame. The request holds it up for longer.
  const slow = `by('f').onsubmit = () => { const request = new XMLHttpRequest(); request.open('GET', '/slow?ms=3000', false); request.send() };`
  const inner = acting.site.url.replace('127.0.0.1', 'localhost') + scripted(FORM + GO, slow + onGo(`by('f').requestSubmit(by('s'))`))
  await acting.open(given(`<iframe src="${inner.replaceAll('&', '&amp;')}"></iframe>`))
  const failure = acting.fails(409, 'approval_stale', [{ type: 'click', ref: await acting.ref('button', 'Go') }])
  await acting.answer(await acting.question(), true)
  const { message, submitted } = await failure
  assert.equal(
    message,
    'The form or the page did not stay the same during this call, or the engine could not check that. This call can have sent a form before that. Read the content of the page before you do anything else.',
  )
  assert.equal(submitted, true)
  await waitFor('the post', () => acting.site.posts.length > 0)
  assert.deepEqual([bodies(acting), acting.questions.length], [['t=1&act=save'], 1])
})

test('a call that ends while a slow site answers a form says that it was sent', async (t) => {
  const acting = await start(t)
  await acting.open(given(`<form action="/slow"><input name="ms" value="20000"><button id="s">Save</button></form>`))
  const failure = acting.fails(504, 'timeout', [click('#s')], { timeoutMs: 10_000 })
  await acting.answer(await acting.question(), true)
  assert.equal((await failure).submitted, true)
  assert.equal(acting.site.asked.filter((path) => path === '/slow').length, 1)
})

test('a held form that the page takes away before the question is an error', async (t) => {
  const acting = await start(t)
  for (const [what, script] of [
    ['made anew', `by('f').replaceWith(by('f').cloneNode(true))`],
    ['removed', `by('f').remove()`],
    ['moved to another document', `document.querySelector('iframe').contentDocument.body.append(by('f'))`],
  ] as const) {
    await t.test(what, async () => {
      await acting.open(scripted(`${FORM}<iframe></iframe>${GO}`, onGo(`by('f').requestSubmit(by('s')); ${script}`)))
      const { message, submitted } = await acting.fails(409, 'approval_stale', [click('#go')])
      assert.equal(message, lost().message)
      assert.equal(submitted, undefined)
    })
  }
  await sleep(100)
  assert.deepEqual([acting.site.posts, acting.questions], [[], []])
})

test('the way a form is sent may not change after the question', async (t) => {
  const acting = await start(t)
  for (const change of [`by('f').enctype = 'text/plain'`, `by('f').target = 'x'`, `by('s').formEnctype = 'text/plain'`, `by('s').formTarget = '_blank'`]) {
    for (const [how, action] of [['asked first', click('#s')], ['held', click('#go')]] as const) {
      await t.test(`${change}, ${how}`, async () => {
        const asked = acting.questions.length
        const page = await acting.open(scripted(FORM + GO, onGo(`by('f').requestSubmit(by('s'))`)))
        const failure = acting.fails(409, 'approval_stale', [action])
        const question = await acting.question(asked)
        await page.evaluate(`{ const by = (id) => document.getElementById(id); ${change} }`)
        await acting.answer(question, true)
        await failure
      })
    }
  }
  // Also when it changes in the moment of the click.
  await t.test('while the button is pressed', async () => {
    const asked = acting.questions.length
    await acting.open(scripted(FORM, `by('s').onclick = () => { by('f').enctype = 'text/plain' }`))
    const failure = acting.fails(403, 'approval_denied', [click('#s')])
    await acting.answer(await acting.question(asked), true)
    await acting.answer(await acting.question(asked + 1), false)
    await failure
  })
  await sleep(100)
  assert.deepEqual(acting.site.posts, [])
})

/** The form of `FORM` with its answer in a frame, so that the page stays. */
const FRAMED = `${FORM.replace('<form', '<form target="x"')}<iframe name="x"></iframe>`

/** A page whose guard belongs to call 1. */
async function guarded(t: TestContext, html = FORM, script = '') {
  const acting = await start(t)
  await acting.open(scripted(html, script))
  const frame = acting.page.mainFrame()
  await install(frame)
  const arm = (call: number): Promise<number> => callPage(frame, 'arm', call, Date.now() + 60_000)
  await arm(1)
  const send = (script = `document.getElementById('f').requestSubmit()`): Promise<unknown> => frame.evaluate(script)
  /** Sends the form, takes the question about it and allows it. */
  const allowed = async (script?: string): Promise<number> => {
    await send(script)
    assert.equal(await callPage(frame, 'next'), 'held')
    const question = await callPage(frame, 'question')
    assert.ok(question)
    assert.equal(await callPage(frame, 'allow', question.id), true)
    return question.id
  }
  /** What the site got and whether the page holds a form, a moment later. */
  const outcome = async (): Promise<[number, boolean]> => {
    await sleep(300)
    return [acting.site.posts.length, await callPage(frame, 'holds')]
  }
  return { frame, arm, send, allowed, outcome }
}

test('what the user allowed is over when the guard goes out', async (t) => {
  const { frame, arm, send, allowed, outcome } = await guarded(t)
  await allowed()
  await callPage(frame, 'disarm', 1)
  await arm(2)
  await send()
  assert.deepEqual(await outcome(), [0, true])
})

test('what is held when the guard goes out is dropped', async (t) => {
  const { frame, arm, send, outcome } = await guarded(t)
  await send()
  assert.equal(await callPage(frame, 'holds'), true)
  await callPage(frame, 'disarm', 1)
  await arm(2)
  assert.deepEqual(await outcome(), [0, false])
})

test('a later call drops what was in the page before it began', async (t) => {
  type Guarded = Awaited<ReturnType<typeof guarded>>
  /** A moment that is well apart from what comes before it and after it. */
  const moment = async (): Promise<number> => {
    await sleep(50)
    const now = Date.now()
    await sleep(50)
    return now
  }
  const armSince = ({ frame }: Guarded, since: number): Promise<number> => callPage(frame, 'arm', 2, Date.now() + 60_000, [], since)
  for (const [what, work, holds] of [
    ['a form that was held', async (page: Guarded) => {
      await page.send()
      await armSince(page, await moment())
    }, false],
    ['an answer of the user', async (page: Guarded) => {
      await page.allowed()
      await armSince(page, await moment())
      await page.send()
    }, true],
    ['but not a form that was held after it began', async (page: Guarded) => {
      const began = await moment()
      await page.send()
      await armSince(page, began)
    }, true],
    ['but not a form that was sent once more after it began', async (page: Guarded) => {
      await page.send()
      const began = await moment()
      await page.send()
      await armSince(page, began)
    }, true],
    ['but nothing when it does not say when it began', async (page: Guarded) => {
      await page.send()
      await moment()
      await page.arm(2)
    }, true],
  ] as const) {
    await t.test(what, async (t) => {
      const page = await guarded(t)
      await work(page)
      assert.deepEqual(await page.outcome(), [0, holds])
    })
  }
})

test('the end of an older call leaves the guard of a newer one', async (t) => {
  for (const [what, calls] of [
    ['the newer one came last', [1, 2]],
    ['the older one came again', [2, 1]],
  ] as const) {
    await t.test(what, async (t) => {
      const { frame, arm, send, outcome } = await guarded(t)
      for (const call of calls) await arm(call)
      await callPage(frame, 'disarm', 1)
      await send()
      assert.deepEqual(await outcome(), [0, true])
    })
  }
})

test('a held form that the page sends after Allow is not sent again', async (t) => {
  const { frame, send, allowed, outcome } = await guarded(t, FRAMED)
  const id = await allowed()
  await send()
  assert.equal(await callPage(frame, 'release', id), 'sent')
  assert.deepEqual(await outcome(), [1, false])
})

test('an answer is over when the browser refused to send the form', async (t) => {
  const { frame, send, allowed, outcome } = await guarded(t)
  const id = await allowed()
  await frame.evaluate(`document.getElementById('t').setCustomValidity('no')`)
  assert.equal(await callPage(frame, 'release', id), 'refused')
  await frame.evaluate(`document.getElementById('t').setCustomValidity('')`)
  await send()
  assert.deepEqual(await outcome(), [0, true])
})

test('an answer is only for the form it was given to, also when another one holds the same', async (t) => {
  const two = FORM + FORM.replace('id="f"', 'id="g"')
  const twice = FORM.replace('</form>', '<button name="act" value="save">Save</button></form>')
  for (const [what, html, first, second] of [
    ['another form', two, `document.forms[0].requestSubmit()`, `document.forms[1].requestSubmit()`],
    ['another button of the form', twice, `document.forms[0].requestSubmit(document.forms[0][1])`, `document.forms[0].requestSubmit(document.forms[0][2])`],
  ] as const) {
    await t.test(what, async (t) => {
      const { send, allowed, outcome } = await guarded(t, html)
      await allowed(first)
      await send(second)
      assert.deepEqual(await outcome(), [0, true])
    })
  }
})
