import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import type { Failure } from '../helpers/api.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const SLOW = given('<form action="/slow"><input id="ms" name="ms" value="20000"><button id="send">Send</button></form>')
const BUSY = given(
  `<form method="post" action="/posted"><input id="ms"><button id="send">Send</button></form><script>document.forms[0].onsubmit = () => { for (const end = Date.now() + 5000; Date.now() < end;); }</script>`,
)

const ENDINGS = {
  'the engine stops': { status: 503, code: 'shutting_down', end: (acting: Acting): Promise<unknown> => acting.engine.engine.stop() },
  'the token changes': { status: 401, code: 'unauthorized', end: (acting: Acting): Promise<unknown> => acting.engine.ok({ type: 'settings.update', token: 'n'.repeat(43) }) },
}
const CALLS = {
  actions: (acting: Acting, status: number, code: string): Promise<Failure> => acting.fails(status, code, [{ type: 'click', selector: '#send' }]),
  form: (acting: Acting, status: number, code: string): Promise<Failure> => acting.formFails(status, code, { fields: [{ selector: '#ms', value: '20000' }], submit: true }),
}

const start = (t: TestContext): Promise<Acting> => startActing(t, { readyMs: 5_000 })

for (const [ending, { status, code, end }] of Object.entries(ENDINGS)) {
  for (const [route, call] of Object.entries(CALLS)) {
    test(`a call to ${route} says that it has sent a form when ${ending}`, async (t) => {
      const acting = await start(t)
      await acting.open(SLOW)
      const failed = call(acting, status, code)
      await acting.answer(await acting.question(), true)
      await waitFor('the form', () => acting.site.asked.includes('/slow'))
      await sleep(300)
      const ended = Date.now()
      const ending = end(acting)
      const { submitted, message } = await failed
      assert.equal(submitted, true, message)
      assert.ok(Date.now() - ended < 1_500)
      await ending
    })

    test(`a call to ${route} says that it may have sent a form when ${ending} and the page does not answer`, async (t) => {
      const acting = await start(t)
      await acting.open(BUSY)
      const failed = call(acting, status, code)
      await acting.answer(await acting.question(), true)
      await sleep(1_500)
      const ended = Date.now()
      const ending = end(acting)
      const { submitted } = await failed
      assert.equal(submitted, true)
      assert.ok(Date.now() - ended < 1_500)
      await ending
    })
  }

  test(`the answer has the results of the call when ${ending} after a form`, async (t) => {
    const acting = await start(t)
    await acting.open(given('<form method="post" action="/posted" target="frame"><button id="send">Send</button></form><iframe name="frame"></iframe>'))
    const failed = acting.fails(status, code, [{ type: 'click', selector: '#send' }, { type: 'wait', ms: 20_000 }])
    await acting.answer(await acting.question(), true)
    await waitFor('the form', () => acting.site.posts.length === 1)
    await sleep(1_000)
    const ending = end(acting)
    const { submitted, tabId, index, results } = await failed
    assert.deepEqual([submitted, tabId, index, results?.map(({ submitted }) => submitted)], [true, acting.tabId, 1, [true]])
    await ending
  })

  test(`a call that has sent no form says so when ${ending}`, async (t) => {
    const acting = await start(t)
    await acting.open(SLOW)
    const failed = acting.fails(status, code, [{ type: 'wait', ms: 20_000 }])
    await sleep(500)
    const ending = end(acting)
    assert.equal((await failed).submitted, undefined)
    await ending
  })
}
