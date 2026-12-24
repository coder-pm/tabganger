import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Limits } from '../../src/limits.ts'
import { startActing } from '../helpers/acting.ts'
import { tempDir } from '../helpers/cleanup.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import { given } from '../site/server.ts'

const TIMES: Partial<Limits> = { challengeGraceMs: 200, challengeLookMs: 50, challengeMs: 200, challengeLateLookMs: 60_000 }
const click = (target: object): object => ({ type: 'click', ...target })
/** It fills the frame, so that every click on the frame would hit it. */
const BOX = `<input id="box" type="checkbox" aria-label="I am not a robot" style="position:fixed;inset:0;width:100%;height:100%;margin:0">
<form method="post" action="/checked"><button>Verify</button><input id="text"><input id="file" type="file"></form>
<script>for (const type of ['mousedown', 'keydown', 'input']) addEventListener(type, () => { document.body.dataset.touched = type }, true)</script>`

for (const [name, address] of Object.entries(SERVICES)) {
  test(`no click and no key goes into the frame of ${name}`, async (t) => {
    const acting = await startActing(t, TIMES)
    const posts = await playServices(acting, BOX)
    const page = await acting.open(
      given(`<h1>Log in</h1><form method="post" action="/posted"><input id="user" aria-label="User"></form><iframe id="frame" title="Check" src="${address}" width="304" height="78" style="position:absolute;left:0;top:200px"></iframe><button id="under" style="position:absolute;left:50px;top:220px;z-index:-1">Under</button>`),
    )
    const { elements, snapshot } = await acting.content()
    assert.deepEqual(elements.map(({ role, name }) => [role, name]), [['textbox', 'User'], ['button', 'Under']])
    assert.match(snapshot, /iframe \[ref=/)
    assert.doesNotMatch(snapshot, /robot|Verify/)

    const refused = async (work: Promise<{ message: string }>): Promise<void> => assert.match((await work).message, new RegExp(`check of ${name} that only the user can do.*read the content again`))
    const act = (action: object): Promise<void> => refused(acting.fails(409, 'challenge_required', [action]))
    await act(click({ selector: '#frame' }))
    await act(click({ selector: '#under' }))
    // An agent can guess the ref of an element that is not in the content.
    const path = join(tempDir(t), 'file.txt')
    writeFileSync(path, 'x')
    const refs = (await page.frames()[1]?.evaluate<string[]>(`[...document.querySelectorAll('*')].map((node) => node._ariaRef?.ref).filter(Boolean)`)) ?? []
    const guesses = refs.length > 0 ? refs : Array.from({ length: 12 }, (_, n) => `f1e${n + 1}`)
    let found = 0
    for (const ref of guesses) {
      const answer = await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [click({ ref })] } })
      const { code } = (answer.body as { error: { code: string } }).error
      assert.ok(code === 'challenge_required' || code === 'element_not_found', code)
      if (code !== 'challenge_required') continue
      found++
      await act({ type: 'type', ref, text: 'x' })
      await act({ type: 'upload', ref, path })
      await refused(acting.formFails(409, 'challenge_required', { fields: [{ ref, value: 'x' }] }))
    }
    assert.ok(found > 0)
    for (const key of ['Space', 'Enter', 'a', 'Tab']) {
      await page.focus('#user')
      const { index } = await acting.fails(409, 'challenge_required', [{ type: 'press', key: 'Tab' }, { type: 'press', key }])
      assert.equal(index, 1, key)
    }
    // A field that gives the focus away while someone types.
    await page.evaluate(`document.getElementById('user').oninput = () => document.getElementById('frame').focus()`)
    await act({ type: 'type', selector: '#user', text: 'abc' })
    assert.equal(await page.inputValue('#user'), 'a')

    assert.equal(await page.frames()[1]?.getAttribute('body', 'data-touched'), null)
    assert.deepEqual([posts, acting.questions, acting.engine.state.attention], [[], [], []])
    // The rest of the page can be used and the user can do the check.
    await page.evaluate(`document.getElementById('user').oninput = null`)
    await acting.act([{ type: 'type', selector: '#user', text: 'me' }])
    await page.frames()[1]?.click('#box')
    assert.equal(await page.frames()[1]?.isChecked('#box'), true)
  })
}

test('the frame of a service counts also inside of another frame and with the question about forms off', async (t) => {
  const acting = await startActing(t, TIMES)
  await playServices(acting, BOX)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, askBeforeSubmit: false })
  const inner = given(`<style>body { margin: 0 }</style><iframe src="${SERVICES.hCaptcha}" width="300" height="140" frameborder="0"></iframe>`)
  const page = await acting.open(given(`<input id="user"><iframe id="frame" src="${inner}" width="300" height="140"></iframe>`))
  assert.doesNotMatch((await acting.content()).snapshot, /robot/)
  await acting.fails(409, 'challenge_required', [click({ selector: '#frame' })])
  await page.focus('#user')
  await acting.fails(409, 'challenge_required', [{ type: 'press', key: 'Tab' }, { type: 'press', key: 'Space' }])
  assert.equal(await page.frames()[2]?.getAttribute('body', 'data-touched'), null)
})

const LOGIN = `<h1>Log in</h1><input aria-label="User"><iframe src="${SERVICES.Cloudflare}" width="300" height="65"></iframe>`
const SOLVED = `<h1>Done</h1><iframe src="${SERVICES.Cloudflare}" width="300" height="65"></iframe><input type="hidden" name="cf-turnstile-response" value="x">`
const framed = (attribute: string): string => `<iframe ${attribute} width="500" height="300"></iframe>`
const srcdoc = (html: string): string => `srcdoc="${html.replaceAll('"', '&quot;')}"`

test('the box of Cloudflare in a frame is judged by the frame that it is in', async (t) => {
  const acting = await startActing(t, TIMES)
  await playServices(acting, '<p>Box</p>')
  const other = (html: string): string => acting.site.url.replace('127.0.0.1', 'localhost') + given(html)
  const open = (body: string): Promise<{ status: number }> => acting.agent.call('POST', `/tabs/${acting.tabId}/navigate`, { body: { url: acting.site.url + given(body), challengeTimeoutMs: 0 } })
  for (const [what, body] of Object.entries({
    'a form in a frame of the site': framed(`src="${given(LOGIN)}"`),
    'a form in a frame of another site': framed(`src="${other(LOGIN)}"`),
    'a form in a frame with its own text': framed(srcdoc(LOGIN)),
    'a solved box in a frame of the site': framed(`src="${given(SOLVED)}"`),
    'a solved box in a frame of another site': framed(`src="${other(SOLVED)}"`),
    'a solved box in a frame with its own text': framed(srcdoc(SOLVED)),
  })) {
    assert.equal((await open(body)).status, 200, what)
  }
  const bare = SOLVED.replace('cf-turnstile-response', 'another-name')
  for (const [what, body] of Object.entries({
    'a box in the page': bare,
    'a box in a frame': framed(`src="${given(bare)}"`),
    'a box in a frame of another site': framed(`src="${other(bare)}"`),
    'an answer in the page for a box in a frame': `<input type="hidden" name="cf-turnstile-response" value="x">${framed(`src="${given(bare)}"`)}`,
  })) {
    assert.equal((await open(body)).status, 409, what)
  }
})
