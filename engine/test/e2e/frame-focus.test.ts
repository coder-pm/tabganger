import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { CDPSession, ElementHandle, Frame, Page } from 'patchright'
import { isServiceFrame } from '../../src/challenge.ts'
import type { Limits } from '../../src/limits.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const TIMES: Partial<Limits> = { challengeGraceMs: 200, challengeLookMs: 50, challengeMs: 200, challengeLateLookMs: 60_000 }

const type = (selector: string, text: string, clear = true): object => ({ type: 'type', selector, text, clear })
const EDITOR = '<body contenteditable><p>Elsewhere</p>'

/** The address of the same test site under another name, so that the browser gives its frames a process of their own. */
const foreign = (acting: Acting, html: string): string => acting.site.url.replace('127.0.0.1', 'localhost') + given(html)

/** The ref of each editor of a frame, once there are this many. */
function editors(acting: Acting, count: number): Promise<string[]> {
  return waitFor('the editors', async () => {
    const refs = (await acting.content()).elements.filter(({ editable, ref }) => editable && ref.startsWith('f')).map(({ ref }) => ref)
    return refs.length === count ? refs : null
  })
}

const textIn = (frame: Frame | undefined): Promise<string> | undefined => frame?.evaluate<string>('document.body.innerText.trim()')

/**
 * The user works in the window of another browser and goes back to it after every click of the engine,
 * which makes the window of the tab the active one. The engine does not touch the page in the other one.
 */
async function workElsewhere(t: TestContext, acting: Acting): Promise<void> {
  const profileId = await acting.engine.create('elsewhere')
  await acting.agent.openTab(profileId, `${acting.site.url}/`)
  const page = await acting.engine.context(profileId).newPage()
  await page.goto(`${acting.site.url}/frame-editors`)
  const frame = await waitFor('the frame of another site', () => page.frames().find((one) => one.url().endsWith('/frame-editors/other')))
  const goBack = async (): Promise<void> => {
    await waitFor('the focus of the screen', async () => {
      await page.bringToFront()
      await frame.focus('body')
      // Nothing emulates the focus here, so this is what the screen says.
      return frame.evaluate<boolean>('document.hasFocus()')
    })
  }
  // The engine clicks on handles, which all have this prototype.
  const handles = Object.getPrototypeOf(await page.evaluateHandle('document.body')) as ElementHandle
  const click = Reflect.get(handles, 'click') as (...args: unknown[]) => Promise<void>
  t.mock.method(handles, 'click', async function (this: ElementHandle, ...args: unknown[]) {
    await click.apply(this, args)
    await goBack()
  })
  await goBack()
}

test('a text goes into an editor in a frame of another site while the user works in another window', async (t) => {
  const acting = await startActing(t)
  await acting.open('/frame-editors')
  await workElsewhere(t, acting)
  const ref = (await editors(acting, 6)).at(-1)
  assert.deepEqual((await acting.act([{ type: 'type', ref, text: 'first line\nsecond' }])).results, [{ type: 'type' }])
  const { elements } = await acting.content()
  assert.equal(elements.find((element) => element.ref === ref)?.value, 'first line\nsecond')
})

test('while the user works in another window each text goes where it belongs', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(`<input id="input"><iframe width="400" height="80" src="${foreign(acting, EDITOR)}"></iframe>`))
  await workElsewhere(t, acting)
  const [ref] = await editors(acting, 1)
  const frame = page.frames()[1]
  const read = async (): Promise<unknown[]> => [await page.inputValue('#input'), await textIn(frame), await frame?.evaluate('document.hasFocus()')]
  await acting.act([type('#input', 'one'), { type: 'type', ref, text: 'two' }])
  assert.deepEqual(await read(), ['one', 'two', true])
  await acting.act([{ type: 'type', ref, text: 'three' }, type('#input', 'four')])
  assert.deepEqual(await read(), ['four', 'three', false])
})

test('a frame of another site that goes away does not take the focus of the others', async (t) => {
  const acting = await startActing(t)
  const frames = ['gone', 'kept'].map((id) => `<iframe id="${id}" width="400" height="80" src="${foreign(acting, `<body contenteditable><p>${id}</p>`)}"></iframe>`)
  const page = await acting.open(given(frames.join('')))
  await workElsewhere(t, acting)
  const ref = (await editors(acting, 2))[1]
  await acting.act([{ type: 'type', ref, text: 'one' }])
  await page.evaluate(`document.getElementById('gone').remove()`)
  await waitFor('the end of the frame', () => page.frames().length === 2)
  await acting.act([{ type: 'type', ref, text: ' two', clear: false }])
  assert.equal(await textIn(page.frames()[1]), 'one two')
})

test('the frame of a challenge service gets no focus emulation, keeps no session and says what the screen says', async (t) => {
  const acting = await startActing(t, TIMES)
  await playServices(acting, '<input id="box">')
  const context = acting.engine.context(acting.profileId)
  const sessions: Array<{ sent: string[]; isBack: boolean }> = []
  const open = context.newCDPSession.bind(context)
  t.mock.method(context, 'newCDPSession', async (target: Page | Frame) => {
    const session = await open(target)
    if (!('parentFrame' in target) || !isServiceFrame(target)) return session
    const seen = { sent: [] as string[], isBack: false }
    sessions.push(seen)
    const [send, detach] = [session.send.bind(session) as (...args: unknown[]) => Promise<unknown>, session.detach.bind(session)]
    t.mock.method(session, 'send', ((...args: unknown[]) => {
      seen.sent.push(String(args[0]))
      return send(...args)
    }) as CDPSession['send'])
    t.mock.method(session, 'detach', async () => {
      await detach()
      seen.isBack = true
    })
    return session
  })
  const page = await acting.open(given(`<input id="input"><iframe title="Check" src="${SERVICES.hCaptcha}" width="304" height="78"></iframe>`))
  const frame = await waitFor('the frame of the service', () => page.frames().find(isServiceFrame))
  await workElsewhere(t, acting)
  await acting.content()
  await frame.focus('#box')
  assert.equal(await page.evaluate('document.activeElement.title'), 'Check')
  // Before the engine presses a key: after that the browser takes the window for the active one.
  assert.equal(await frame.evaluate('document.hasFocus()'), false)
  await acting.act([type('#input', 'text')])
  assert.ok(sessions.length > 0)
  // Nobody waits for that.
  await waitFor('the end of the sessions', () => sessions.every(({ isBack }) => isBack))
  assert.ok(!sessions.some(({ sent }) => sent.includes('Emulation.setFocusEmulationEnabled')), JSON.stringify(sessions))
})
