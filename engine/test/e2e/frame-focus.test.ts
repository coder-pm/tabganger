import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CDPSession, ElementHandle, Frame, Page } from 'patchright'
import { isOfService, isServiceFrame } from '../../src/challenge.ts'
import type { Limits } from '../../src/limits.ts'
import { callPage, install } from '../../src/page-call.ts'
import { TOOLS_KEY } from '../../src/page-tools.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { playServices, SERVICES } from '../helpers/services.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const TIMES: Partial<Limits> = { challengeGraceMs: 200, challengeLookMs: 50, challengeMs: 200, challengeLateLookMs: 60_000 }

/** For the tests with `workElsewhere`. The windows of a quiet run never come to the front. */
const NEEDS_FOCUS = {
  skip: process.env.TABGANGER_TEST_QUIET === '1' && 'needs a browser window that has the focus, which a quiet run never gives',
}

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

test('a text goes into an editor in a frame of another site while the user works in another window', NEEDS_FOCUS, async (t) => {
  const acting = await startActing(t)
  await acting.open('/frame-editors')
  await workElsewhere(t, acting)
  const ref = (await editors(acting, 6)).at(-1)
  assert.deepEqual((await acting.act([{ type: 'type', ref, text: 'first line\nsecond' }])).results, [{ type: 'type' }])
  const { elements } = await acting.content()
  assert.equal(elements.find((element) => element.ref === ref)?.value, 'first line\nsecond')
})

test('while the user works in another window each text goes where it belongs', NEEDS_FOCUS, async (t) => {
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

test('a frame of another site that goes away does not take the focus of the others', NEEDS_FOCUS, async (t) => {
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

interface FrameSession {
  frame: Frame
  sent: string[]
  isBack: boolean
}

/** Every session that the engine opens for a frame from now on. */
function watchSessions(t: TestContext, acting: Acting): FrameSession[] {
  const context = acting.engine.context(acting.profileId)
  const sessions: FrameSession[] = []
  const open = context.newCDPSession.bind(context)
  t.mock.method(context, 'newCDPSession', async (target: Page | Frame) => {
    const session = await open(target)
    if (!('parentFrame' in target)) return session
    const seen: FrameSession = { frame: target, sent: [], isBack: false }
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
  return sessions
}

const EMULATION = 'Emulation.setFocusEmulationEnabled'
/** Where the frames are that got the focus emulation, each with whether its session was given back. */
const emulated = (sessions: FrameSession[]): Array<[string, boolean]> =>
  sessions.filter(({ sent }) => sent.includes(EMULATION)).map(({ frame, isBack }) => [frame.url(), isBack])

test('the frame of a challenge service gets no focus emulation, keeps no session and says what the screen says', NEEDS_FOCUS, async (t) => {
  const acting = await startActing(t, TIMES)
  await playServices(acting, '<input id="box">')
  const sessions = watchSessions(t, acting)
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
  assert.deepEqual(emulated(sessions), [])
})

/** A page that writes down what it is told about the focus, from its first script on. */
const LOG = `<script>
  const focus = []
  const note = () => {
    if (document.hasFocus() !== focus.at(-1)) focus.push(document.hasFocus())
    document.documentElement.dataset.focus = JSON.stringify(focus)
  }
  note()
  setInterval(note, 5)
</script>`
/** The host of reCAPTCHA has other pages too. */
const NEIGHBOUR = new URL('/other', SERVICES.reCAPTCHA).href
const INNER = 'https://inner.example/puzzle'
/** One that reCAPTCHA could have put into its own frame. */
const OWN_INNER = 'https://puzzle.google.com/inner'
const framed = (id: string, src: string): string => `<iframe id="${id}" src="${src}" width="304" height="78"></iframe>`
const at = (page: Page, url: string): Promise<Frame> => waitFor(`the frame at ${url}`, () => page.frames().find((frame) => frame.url() === url))
const readFocus = (frame: Frame): Promise<boolean[]> => frame.evaluate<boolean[]>('JSON.parse(document.documentElement.dataset.focus)')
/** What the page was told, with time for a change that must not come. */
const focusLog = async (frame: Frame): Promise<boolean[]> => {
  await sleep(200)
  return readFocus(frame)
}

/** An agent whose pages hold frames of services, which write down their focus. */
async function startServices(t: TestContext, body = `<input id="box">${LOG}`): Promise<{ acting: Acting; sessions: FrameSession[] }> {
  const acting = await startActing(t, TIMES)
  await playServices(acting, body)
  for (const inner of [INNER, OWN_INNER]) {
    await acting.engine.context(acting.profileId).route(`${inner}**`, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><input id="box"><textarea>A text</textarea>${LOG}` }))
  }
  return { acting, sessions: watchSessions(t, acting) }
}

test('the frame of a service says what the screen says beside another frame of its site', NEEDS_FOCUS, async (t) => {
  const { acting, sessions } = await startServices(t)
  const page = await acting.open(given(framed('map', NEIGHBOUR) + framed('check', SERVICES.reCAPTCHA)))
  await workElsewhere(t, acting)
  const service = await at(page, SERVICES.reCAPTCHA)
  await service.focus('#box')
  await acting.content()
  assert.deepEqual(await focusLog(service), [false])
  assert.deepEqual(emulated(sessions), [])
  // Once the service is gone the other frame is one like any other.
  await page.evaluate(`document.getElementById('check').remove()`)
  await waitFor('the end of the frame', () => page.frames().length === 2)
  await acting.content()
  assert.deepEqual(emulated(sessions), [[NEIGHBOUR, false]])
})

test('a service that comes later starts without the focus emulation of a frame of its site', NEEDS_FOCUS, async (t) => {
  const { acting, sessions } = await startServices(t)
  const page = await acting.open(given(framed('map', NEIGHBOUR)))
  await workElsewhere(t, acting)
  const neighbour = await at(page, NEIGHBOUR)
  await neighbour.focus('#box')
  await acting.content()
  await waitFor('the focus of the neighbour', async () => (await readFocus(neighbour)).includes(true))
  assert.deepEqual(await focusLog(neighbour), [false, true])
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(framed('check', 'about:blank'))}); document.getElementById('check').focus()`)
  await page.evaluate(`document.getElementById('check').src = ${JSON.stringify(SERVICES.reCAPTCHA)}`)
  assert.deepEqual(await focusLog(await at(page, SERVICES.reCAPTCHA)), [false])
  await acting.content()
  assert.deepEqual(await focusLog(await at(page, SERVICES.reCAPTCHA)), [false])
  assert.deepEqual(emulated(sessions), [[NEIGHBOUR, true]])
})

test('a frame inside of the frame of a service belongs to it', NEEDS_FOCUS, async (t) => {
  const { acting, sessions } = await startServices(t, `<textarea>A text</textarea>${framed('inner', INNER)}`)
  const page = await acting.open(given(`<input id="text"><button id="go" type="button">Go</button>${framed('check', SERVICES.hCaptcha)}`))
  await workElsewhere(t, acting)
  const inner = await at(page, INNER)
  await inner.focus('#box')
  await acting.content()
  assert.deepEqual(await focusLog(inner), [false])
  // A text in the check is no text that the page can send.
  await acting.act([{ type: 'click', selector: '#go' }])
  assert.deepEqual(acting.questions, [])
  // It is not in the question about another text either and does not make the answer stale.
  const posting = acting.act([type('#text', 'Hello'), { type: 'click', selector: '#go' }])
  const question = await acting.question()
  assert.deepEqual((question.summary as { fields: Array<{ value?: string }> }).fields.map(({ value }) => value), ['Hello'])
  await acting.answer(question, true)
  await posting
  assert.deepEqual(emulated(sessions), [])
})

test('nothing of the engine is put into a frame that a service has made inside of its own', async (t) => {
  const { acting } = await startServices(t, `<form><input></form>${framed('inner', OWN_INNER)}${framed('foreign', INNER)}`)
  const page = await acting.open(given(`<input id="text"><button id="go" type="button">Go</button><iframe id="other" srcdoc="<p>Other</p>"></iframe>${framed('check', SERVICES.reCAPTCHA)}`))
  const [service, inner, foreign] = [await at(page, SERVICES.reCAPTCHA), await at(page, OWN_INNER), await at(page, INNER)]
  const hasTools = (frame: Frame): Promise<boolean> => frame.evaluate<boolean>(`Symbol.for(${JSON.stringify(TOOLS_KEY)}) in globalThis`)
  for (const [what, work] of [
    ['a click', () => acting.act([{ type: 'click', selector: '#go' }])],
    ['a press', () => acting.act([{ type: 'press', key: 'Enter' }])],
    ['a read', () => acting.content()],
    ['a question', async () => {
      const posting = acting.act([type('#text', 'Hello'), { type: 'click', selector: '#go' }])
      await acting.answer(await acting.question(), true)
      await posting
    }],
  ] as const) {
    await work()
    assert.deepEqual([await hasTools(inner), await hasTools(service)], [false, false], what)
  }
  // In the other frames it is. The page around can have sent one of another site there, so the forms in it are guarded.
  assert.deepEqual(await Promise.all([page.mainFrame(), await at(page, 'about:srcdoc'), foreign].map(hasTools)), [true, true, true])
})

for (const [what, field, takesText] of [
  ['an editor that is the whole frame', '<body contenteditable id="field">Old', false],
  ['an input', '<input id="field">', true],
  ['a textarea', '<textarea id="field"></textarea>', true],
] as const) {
  test(`a text for ${what} beside a service ${takesText ? 'goes in' : 'needs the window'} while the user works in another window`, takesText ? NEEDS_FOCUS : {}, async (t) => {
    const { acting } = await startServices(t)
    const address = 'https://docs.google.com/form'
    await acting.engine.context(acting.profileId).route(address, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>${field}` }))
    const page = await acting.open(given(framed('form', address) + framed('check', SERVICES.reCAPTCHA)))
    const frame = await at(page, address)
    await at(page, SERVICES.reCAPTCHA)
    if (takesText) await workElsewhere(t, acting)
    else {
      // Whether the window of the tab loses the focus of the screen is not in the hands of a test: on a display
      // without a window manager and on macOS it can keep it while another window is in front. So the frame is
      // made to say that it has lost it, in the world of the page in which the engine asks.
      await frame.evaluate(`(() => {
        const real = Document.prototype.hasFocus
        Document.prototype.hasFocus = () => false
        globalThis.backInFront = () => { Document.prototype.hasFocus = real }
      })()`)
    }
    const ref = (await acting.content()).elements.find((element) => element.ref.startsWith('f'))?.ref
    const text = { type: 'type', ref, text: 'hello' }
    if (takesText) await acting.act([text])
    else {
      const { message } = await acting.fails(400, 'bad_request', [text])
      assert.match(message, /check.*only while the browser window is in front.*Nothing was typed.*bring the window.*to the front/)
    }
    const read = (): Promise<string> => frame.evaluate<string>(`(({ value }, { innerText }) => value ?? innerText.trim())(document.getElementById('field'), document.body)`)
    assert.equal(await read(), takesText ? 'hello' : 'Old')
    // The advice holds: once the user is back in the window of the tab, the same call goes through.
    t.mock.restoreAll()
    if (!takesText) {
      await frame.evaluate('globalThis.backInFront()')
      // With the windows of other tests on the same screen, a test can not keep the window in front either.
      // So the browser is told to treat this frame as it treats one in the window in front.
      const session = await page.context().newCDPSession(frame)
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    }
    await page.bringToFront()
    await acting.act([text])
    assert.equal(await read(), 'hello')
  })
}

test('a text for an editor that is the whole frame goes in beside a service without a window', NEEDS_FOCUS, async (t) => {
  const acting = await startActing(t, TIMES)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless: true })
  await playServices(acting, '<input id="box">')
  const address = 'https://docs.google.com/form'
  await acting.engine.context(acting.profileId).route(address, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body contenteditable id="field">Old' }))
  const page = await acting.open(given(framed('form', address) + framed('check', SERVICES.reCAPTCHA)))
  assert.equal(acting.engine.profile(acting.profileId)?.hasWindow, false)
  const frame = await at(page, address)
  await at(page, SERVICES.reCAPTCHA)
  const ref = (await acting.content()).elements.find((element) => element.ref.startsWith('f'))?.ref
  // Another tab and another browser without a window do not take the focus away.
  await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
  await workElsewhere(t, acting)
  await acting.act([{ type: 'type', ref, text: 'hello' }])
  assert.equal(await textIn(frame), 'hello')
})

for (const [what, script] of [['its hash', `location.hash = 'x'`], ['its query', `history.pushState(null, '', '?x')`]] as const) {
  test(`a frame on its way to a service is not forgotten when it changes ${what}`, async (t) => {
    const { acting, sessions } = await startServices(t)
    const { promise: held, resolve: letGo } = Promise.withResolvers<void>()
    const slow = new URL('/recaptcha/slow', SERVICES.reCAPTCHA).href
    await acting.engine.context(acting.profileId).route(slow, async (route) => {
      await held
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><input>' })
    })
    const page = await acting.open(given(framed('map', NEIGHBOUR) + framed('moving', '/')))
    const moving = await waitFor('the other frame', () => page.frames().find((frame) => frame.parentFrame() && frame.url().startsWith(acting.site.url)))
    const count = (): number => emulated(sessions).filter(([, isBack]) => !isBack).length
    await acting.content()
    assert.equal(count(), 1)
    const asked = page.waitForEvent('request', (request) => request.url() === slow)
    await page.evaluate(`document.getElementById('moving').src = ${JSON.stringify(slow)}`)
    await asked
    const changed = page.waitForEvent('framenavigated', (frame) => frame === moving)
    await moving.evaluate(script)
    await changed
    await acting.content()
    assert.equal(count(), 0)
    letGo()
    await at(page, slow)
  })
}

test('the look for a challenge gives a frame of a service no focus emulation', async (t) => {
  // The box of Cloudflare is judged by the frame that it is in, which belongs to a service here.
  const { acting, sessions } = await startServices(t, framed('box', SERVICES.Cloudflare))
  await acting.open(given(`<input>${framed('check', SERVICES.hCaptcha)}`))
  await waitFor('the look into the frame of the service', () => sessions.some(({ frame }) => frame.url() === SERVICES.hCaptcha))
  await acting.content()
  assert.deepEqual(emulated(sessions), [])
})

test('the read of the content gives a frame of a service that has just come no focus emulation', async (t) => {
  const { acting, sessions } = await startServices(t)
  const page = await acting.open(given('<input>'))
  const main = page.mainFrame()
  const evaluate = main.evaluate.bind(main) as (...args: unknown[]) => Promise<unknown>
  t.mock.method(main, 'evaluate', (async (...args: unknown[]) => {
    const isLast = Array.isArray(args[1]) && args[1][1] === 'documentId'
    const answer = await evaluate(...args)
    // After this the engine has asked the frames for their fields and has not taken its snapshot.
    if (isLast && page.frames().length === 1) {
      await evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(framed('check', SERVICES.hCaptcha))})`)
      await at(page, SERVICES.hCaptcha)
    }
    return answer
  }) as Frame['evaluate'])
  await acting.content()
  assert.ok(sessions.some(({ frame }) => isOfService(frame)))
  assert.deepEqual(emulated(sessions), [])
})

test('the point of a click in a frame is counted from inside its border and its padding', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<iframe style="position:absolute;left:0;top:0;width:300px;height:200px;border:30px solid;padding:10px"></iframe>'))
  const frame = page.mainFrame()
  await install(frame)
  const { kind, point } = await callPage(frame, 'at', 90, 60)
  assert.deepEqual([kind, point], ['frame', { x: 50, y: 20 }])
})
