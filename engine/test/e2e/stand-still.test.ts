import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Job } from '../../src/jobs.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'
import { busyPage, endCallAtRestore, watchJobs } from '../helpers/out-of-time.ts'
import type { Page } from '../helpers/user.ts'
import { processesWith, waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

type CDPSession = Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>>

const CLICK = [{ type: 'click', selector: '#go' }]
/** Counts its clicks and keeps the time of the last one, where a test can read them. */
const button = (style = ''): string =>
  `<button id="go" type="button" style="${style}" onclick="this.dataset.clicks = Number(this.dataset.clicks ?? 0) + 1; this.dataset.clickedAt = performance.now()">Go</button>`
/** A button that a script of the page moves. */
const moving = (script: string): string =>
  given(`${button('position: absolute; left: 100px; top: 100px')}<script>const go = document.getElementById('go');${script}</script>`)
/** No two frames in a row show the button at the same place, so it never seems to stand still. */
const MOVES_EACH_FRAME = `
      let step = 0
      const move = () => { step = (step + 1) % 40; go.style.left = step + 'px'; requestAnimationFrame(move) }
      requestAnimationFrame(move)`
const WITHOUT_END = moving(MOVES_EACH_FRAME)
/** Longer than three tries to click an element that moves. */
const SLIDE_MS = 2_000
/** Moves from the event `slide` on and keeps the time of its stop. */
const SLIDES = moving(`
  go.addEventListener('slide', () => {
    const began = performance.now()
    const move = () => {
      const passed = Math.min(${SLIDE_MS}, performance.now() - began)
      go.style.left = 100 + passed / 4 + 'px'
      if (passed < ${SLIDE_MS}) requestAnimationFrame(move)
      else go.dataset.stoodAt = performance.now()
    }
    move()
  })`)

const noted = (page: Page): Promise<Record<string, string>> => page.evaluate<Record<string, string>>(`({ ...document.getElementById('go').dataset })`)

/** Stops the process that draws the pages of the browser, so that no page gets a frame in this time. Returns what ends that earlier. */
function stopDrawing(t: TestContext, acting: Acting, ms: number): () => void {
  const pids = processesWith('--type=gpu-process').filter((line) => line.includes(acting.dataDir)).map((line) => Number.parseInt(line, 10))
  assert.equal(pids.length, 1, 'one process draws')
  const [pid = 0] = pids
  const goOn = (): boolean => process.kill(pid, 'SIGCONT')
  const timer = setTimeout(goOn, ms)
  onCleanup(t, () => {
    clearTimeout(timer)
    goOn()
  })
  process.kill(pid, 'SIGSTOP')
  return goOn
}

/**
 * Resolves when the browser has drawn the page. When its drawing stops right after a tab has opened, the browser can hold
 * the call before the click begins.
 */
const untilDrawn = (page: Page): Promise<void> => page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))')

test('a button in a frame of another site below the window is clicked', async (t) => {
  const acting = await startActing(t)
  // Another host name is another site for the browser, which does not draw such a frame while it is out of sight.
  const address = acting.site.url.replace('127.0.0.1', 'localhost') + given(button())
  const page = await acting.open(given(`<div style="height: 1200px"></div><iframe src="${address}" width="400" height="300"></iframe>`))
  const frame = await waitFor('the frame', async () => {
    const inner = page.frames()[1]
    return (await inner?.evaluate<boolean>(`document.readyState === 'complete' && document.getElementById('go') !== null`)) ? inner : null
  })
  await acting.act([{ type: 'click', ref: await acting.ref('button', 'Go') }])
  assert.equal(await frame.evaluate(`document.getElementById('go').dataset.clicks`), '1')
})

test('a first action works when the browser draws nothing for a moment', {
  skip: process.platform === 'linux' ? false : 'stops a process of the browser with a signal, tried on Linux only',
}, async (t) => {
  const acting = await startActing(t, { readyMs: 500 })
  const page = await acting.open('/form')
  // Longer than the time that the call has for an element to be ready.
  stopDrawing(t, acting, 1_000)
  await acting.act([{ type: 'click', selector: '#agree' }])
  assert.equal(await page.isChecked('#agree'), true)
})

test('a click waits for a browser that does not draw the page for longer than the press can wait', {
  skip: process.platform === 'linux' ? false : 'stops a process of the browser with a signal, tried on Linux only',
}, async (t) => {
  // With the time that a press waits in a release: a wait that ends after that time would pass with a shorter one.
  const acting = await startActing(t)
  const page = await acting.open(given(button()))
  await untilDrawn(page)
  const logged = captureLog(t)
  const began = performance.now()
  stopDrawing(t, acting, 6_000)
  await acting.act(CLICK)
  const ms = performance.now() - began
  // A timer can end a moment early.
  assert.ok(ms > 5_990, `answered after ${ms} ms`)
  assert.equal((await noted(page)).clicks, '1')
  const [line, ...more] = logged().match(/^.* a click waited for the browser to draw the page.*$/gm) ?? []
  // A slow page does not say in time whether it is hidden.
  assert.match(line ?? '', / info a click waited for the browser to draw the page ms=\d+( hidden=false)?$/)
  assert.deepEqual(more, [])
  assert.doesNotMatch(logged(), /did not draw/)
})

test('a click with little time to spare still clicks when the page is drawn within the time of the press', {
  skip: process.platform === 'linux' ? false : 'stops a process of the browser with a signal, tried on Linux only',
}, async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(button()))
  await untilDrawn(page)
  const began = performance.now()
  stopDrawing(t, acting, 2_000)
  // Beside the time for the press, the call can spare less than the drawing is stopped.
  await acting.act(CLICK, { timeoutMs: 6_000 })
  const ms = performance.now() - began
  // A timer can end a moment early.
  assert.ok(ms > 1_990, `answered after ${ms} ms`)
  assert.equal((await noted(page)).clicks, '1')
})

test('a click on a page that the browser does not draw in the time of the call is refused and the tab stays open', {
  skip: process.platform === 'linux' ? false : 'stops a process of the browser with a signal, tried on Linux only',
}, async (t) => {
  // The call waits for about 2 s and has 2.5 s left for the answer.
  const acting = await startActing(t, { readyMs: 500, spareMs: 2_000, actionMs: 4_500 })
  const page = await acting.open(given(button()))
  await untilDrawn(page)
  const logged = captureLog(t)
  // It calls through.
  const { mock: moves } = t.mock.method(page.mouse, 'move')
  const goOn = stopDrawing(t, acting, 60_000)
  const { message } = await acting.fails(400, 'bad_request', CLICK)
  assert.equal(message, 'The browser did not draw the page in this time, so nothing was clicked. Try again. A larger timeoutMs can help.')
  assert.equal(moves.callCount(), 0)
  assert.ok(await isOpen(acting), 'the tab is open')
  const [line, ...more] = logged().match(/^.* the browser did not draw a page before a click.*$/gm) ?? []
  assert.match(line ?? '', / warn the browser did not draw a page before a click ms=\d+( hidden=false)?$/)
  assert.deepEqual(more, [])
  assert.doesNotMatch(logged(), /a click waited/)
  goOn()
  await untilDrawn(page)
  await sleep(500)
  assert.equal((await noted(page)).clicks, undefined)
  await acting.act(CLICK)
  assert.equal((await noted(page)).clicks, '1')
  // The count sees the mouse of the engine.
  assert.ok(moves.callCount() > 0)
})

test('an element that slides is clicked after it has stopped', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(SLIDES)
  await page.evaluate(`void document.getElementById('go').dispatchEvent(new Event('slide'))`)
  await acting.act(CLICK)
  const { clicks, clickedAt, stoodAt } = await noted(page)
  assert.equal(clicks, '1')
  assert.ok(Number(clickedAt) > Number(stoodAt), `clicked at ${clickedAt}, stood still at ${stoodAt}`)
})

test('an element that never stops moving is refused', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000 })
  const page = await acting.open(WITHOUT_END)
  const { message } = await acting.fails(400, 'bad_request', CLICK)
  assert.match(message, /does not stop moving/)
  assert.equal((await noted(page)).clicks, undefined)
})

test('an element that is removed while it moves is not found', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(WITHOUT_END)
  // The call is waiting for the element by then.
  const removed = sleep(400).then(() => page.evaluate(`document.getElementById('go').remove()`))
  await Promise.all([acting.fails(404, 'element_not_found', CLICK), removed])
})

/**
 * Lets the page remove the button when the engine has begun to wait for this state of it. The library says that a button
 * that is gone stands still and fails when it scrolls to it. For the other states the wait fails. The page gets busy for
 * a time after that and before the engine hears of it. Returns how often that was.
 */
async function removedInWait(t: TestContext, page: Page, state: string, busyMs: number): Promise<() => number> {
  type Name = 'waitForElementState' | 'scrollIntoViewIfNeeded'
  const handles = Object.getPrototypeOf(await page.evaluateHandle('document.body')) as Record<Name, (this: unknown, ...args: unknown[]) => Promise<void>>
  let times = 0
  for (const name of ['waitForElementState', 'scrollIntoViewIfNeeded'] as const) {
    const call = handles[name]
    t.mock.method(handles, name, async function (this: unknown, ...args: unknown[]) {
      if (args[0] === state) await page.evaluate(`document.getElementById('go').remove()`)
      try {
        await call.apply(this, args)
      } catch (error) {
        times += 1
        page.evaluate(`for (const end = Date.now() + ${busyMs}; Date.now() < end;);`).catch(() => {})
        throw error
      }
    })
  }
  return () => times
}

for (const [what, path, state] of [
  ['keeps moving', WITHOUT_END, 'stable'],
  ['is disabled', given(button().replace('<button', '<button disabled')), 'enabled'],
] as const) {
  test(`an element that ${what} is not found when the page removes it and is busy right after`, async (t) => {
    const acting = await startActing(t, { lookMs: 200 })
    const page = await acting.open(path)
    // Longer than a look may take.
    const times = await removedInWait(t, page, state, 1_500)
    await acting.fails(404, 'element_not_found', CLICK)
    assert.equal(times(), 1)
    assert.ok(await isOpen(acting), 'the tab is open')
  })
}

test('an element that is disabled is not found when the page removes it, works, is free for one frame and then blocks', async (t) => {
  const acting = await startActing(t)
  // Each request holds the page until its answer. The second one has none.
  const hold = (path: string): string => `{ const request = new XMLHttpRequest(); request.open('GET', '${path}', false); request.send() }`
  const page = await acting.open(
    given(`${button().replace('<button', '<button disabled')}<script>
      addEventListener('leave', () => setTimeout(() => {
        document.getElementById('go').remove()
        ${hold('/slow?ms=1200')}
        requestAnimationFrame(() => setTimeout(() => ${hold('/silent')}, 0))
      }, 200))
    </script>`),
  )
  const handles = Object.getPrototypeOf(await page.evaluateHandle('document.body')) as { waitForElementState: (this: unknown, ...args: unknown[]) => Promise<void> }
  const { waitForElementState } = handles
  let failure = ''
  t.mock.method(handles, 'waitForElementState', async function (this: unknown, ...args: unknown[]) {
    if (args[0] === 'enabled') await page.evaluate(`void dispatchEvent(new Event('leave'))`)
    try {
      await waitForElementState.apply(this, args)
    } catch (error) {
      failure = String(error)
      throw error
    }
  })
  // The engine waits some seconds for the page after an action that failed. The call has much more than that.
  const timeoutMs = 30_000
  const began = performance.now()
  await acting.fails(404, 'element_not_found', CLICK, { timeoutMs })
  const ms = performance.now() - began
  t.diagnostic(`answered after ${Math.round(ms)} ms`)
  assert.match(failure, /Element is not attached to the DOM/)
  assert.ok(acting.site.asked.includes('/silent'), 'the page blocks')
  assert.ok(ms < timeoutMs / 2, `answered after ${ms} ms`)
  assert.ok(await isOpen(acting), 'the tab is open')
})

/** One card of a row, as wide as the part of the row that shows. */
const card = (content = ''): string => `<div style="flex: 0 0 600px; height: 200px">${content}</div>`
/** A row of five cards that scrolls smoothly and has no scrollbar. The button is in the last card. */
const SMOOTH_ROW = given(`<div style="width: 600px; overflow: hidden; scroll-behavior: smooth; display: flex">${card().repeat(4)}${card(button())}</div>`)
/** A box with its own scrollbar. The button is below its content and slides for a moment when it comes into view the first time. */
const SLIDES_IN = given(`
  <div style="height: 300px; width: 900px; overflow: auto">
    <div style="height: 3000px"></div>
    <div style="position: relative; height: 600px">${button('position: absolute; left: 100px; top: 0')}</div>
  </div>
  <script>
    const go = document.getElementById('go')
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      const began = performance.now()
      const move = () => {
        const passed = Math.min(600, performance.now() - began)
        go.style.left = 100 + passed / 2 + 'px'
        if (passed < 600) requestAnimationFrame(move)
        else go.dataset.stoodAt = performance.now()
      }
      move()
    })
    observer.observe(go)
  </script>`)
/**
 * A box with its own scrollbar that scrolls smoothly. The button keeps every place at which the box was. The box is in
 * a corner, because the wheel is turned near the middle of the window and would scroll a box below the mouse in steps.
 */
const SMOOTH_BOX = given(`
  <div id="box" style="position: fixed; right: 0; bottom: 0; height: 30%; width: 30%; overflow: auto; scroll-behavior: smooth">
    <div style="height: 3000px"></div>
    ${button()}
    <div style="height: 600px"></div>
  </div>
  <script>
    const box = document.getElementById('box')
    const tops = new Set()
    box.addEventListener('scroll', () => {
      tops.add(Math.round(box.scrollTop))
      document.getElementById('go').dataset.tops = [...tops].join()
    })
  </script>`)

test('a button in a row that scrolls smoothly is clicked', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(SMOOTH_ROW)
  await acting.act(CLICK)
  assert.equal((await noted(page)).clicks, '1')
})

test('a button that slides in when it comes into view is clicked after it has stopped', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(SLIDES_IN)
  await acting.act(CLICK)
  const { clicks, clickedAt, stoodAt } = await noted(page)
  assert.equal(clicks, '1')
  assert.ok(Number(clickedAt) > Number(stoodAt), `clicked at ${clickedAt}, stood still at ${stoodAt}`)
})

test('a box that scrolls smoothly is scrolled in one step', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(SMOOTH_BOX)
  await acting.act(CLICK)
  const { clicks, tops } = await noted(page)
  assert.equal(clicks, '1')
  assert.equal(tops?.split(',').length, 1, `places of the box: ${tops}`)
})

/**
 * A box with its own scrollbar and the button 2,000 px down in it. The script runs when the button comes into view the
 * first time. The box is in a corner for the same reason as the one above.
 */
const whenSeen = (script: string): string => given(`
  <div style="position: fixed; right: 0; bottom: 0; height: 30%; width: 30%; overflow: auto">
    <div style="height: 2000px"></div>
    ${button('position: relative')}
    <div style="height: 900px"></div>
  </div>
  <script>
    const go = document.getElementById('go')
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      go.dataset.seen = 'yes'
      ${script}
    })
    observer.observe(go)
  </script>`)

for (const [what, script, reason] of [
  ['starts to move when it comes into view is refused as one that does not stop moving', MOVES_EACH_FRAME, /does not stop moving/],
  ['hides itself when it comes into view is refused as one that is not visible', `go.style.display = 'none'`, /is not visible/],
] as const) {
  test(`an element that ${what}`, async (t) => {
    const acting = await startActing(t, { readyMs: 1_000 })
    const page = await acting.open(whenSeen(script))
    const { message } = await acting.fails(400, 'bad_request', CLICK)
    assert.match(message, reason)
    const { seen, clicks } = await noted(page)
    assert.deepEqual([seen, clicks], ['yes', undefined])
  })
}

/** Does something right before each look of the engine at whether an element is visible. Returns the number of looks. */
async function beforeLook(t: TestContext, page: Page, work: () => Promise<unknown> | void): Promise<() => number> {
  const handles = Object.getPrototypeOf(await page.evaluateHandle('document.body')) as { isVisible: (this: unknown) => Promise<boolean> }
  const { isVisible } = handles
  onCleanup(t, () => {
    handles.isVisible = isVisible
  })
  let looks = 0
  handles.isVisible = async function () {
    looks += 1
    await work()
    return isVisible.call(this)
  }
  return () => looks
}

/** Does something when the library has given up to scroll to an element and before the engine hears of it. */
async function afterScroll(t: TestContext, page: Page, work: () => Promise<unknown> | void): Promise<void> {
  const handles = Object.getPrototypeOf(await page.evaluateHandle('document.body')) as { scrollIntoViewIfNeeded: (this: unknown, options: object) => Promise<void> }
  const { scrollIntoViewIfNeeded } = handles
  t.mock.method(handles, 'scrollIntoViewIfNeeded', async function (this: unknown, options: object) {
    try {
      await scrollIntoViewIfNeeded.call(this, options)
    } catch (error) {
      await work()
      throw error
    }
  })
}

/** Keeps the page busy for a time, right before each look. Returns the number of looks. */
function busyAtLook(t: TestContext, page: Page, ms: number): Promise<() => number> {
  return beforeLook(t, page, () => {
    page.evaluate(`for (const end = Date.now() + ${ms}; Date.now() < end;);`).catch(() => {})
  })
}

/** Resolves when the browser has said that the page crashed. */
async function crash(page: Page, protocol: CDPSession): Promise<void> {
  const crashed = new Promise((resolve) => page.once('crash', resolve))
  // It never answers.
  protocol.send('Page.crash').catch(() => {})
  await crashed
}

const isOpen = async (acting: Acting): Promise<boolean> => (await acting.agent.tabs(acting.profileId)).some(({ id }) => id === acting.tabId)

const HIDES = whenSeen(`go.style.display = 'none'`)
const TOO_LITTLE_TIME = 'The element is hidden or does not stop moving. The call had too little time left to see which. Read the content again, then try again. A larger timeoutMs can help.'
const HIDDEN_OR_MOVING = 'The element is hidden or does not stop moving. The page was too busy to say which. Wait a moment or read the content again, then try again.'
/** The call ends while it waits for the element and keeps 2 s of its time. The look may take longer than that. */
const CUT_SHORT = { spareMs: 2_000, lookMs: 10_000 }

test('an element that hides itself is refused as one that may be hidden when the call ends while the page is busy', async (t) => {
  const acting = await startActing(t, CUT_SHORT)
  const page = await acting.open(HIDES)
  // Longer than the call has left.
  const looks = await busyAtLook(t, page, 4_000)
  const { message } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs: 4_500 })
  assert.equal(message, TOO_LITTLE_TIME)
  assert.equal(looks(), 1)
  assert.ok(await isOpen(acting), 'the tab is open')
})

test('the time in which the engine is held up at the start of the look counts as time of the look', async (t) => {
  const acting = await startActing(t, CUT_SHORT)
  const page = await acting.open(HIDES)
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const looks = await beforeLook(t, page, () => {
    // Longer than what is kept for the answer. The engine runs in this process.
    Atomics.wait(flag, 0, 0, 150)
    // The answer to the look comes when its time is over.
    return sleep(3_000)
  })
  // A call that runs past its time is answered with 504 and loses its tab.
  const { message } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs: 4_500 })
  assert.equal(message, TOO_LITTLE_TIME)
  assert.equal(looks(), 1)
  assert.ok(await isOpen(acting), 'the tab is open')
})

test('an element that hides itself is refused as one that is not visible when the call has little time left', async (t) => {
  // Most of what the call keeps goes to the look.
  const acting = await startActing(t, { spareMs: 950, lookMs: 10_000 })
  const page = await acting.open(HIDES)
  const looks = await beforeLook(t, page, () => {})
  const { message } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs: 4_000 })
  assert.match(message, /is not visible/)
  assert.equal(looks(), 1)
})

test('the engine does not look at an element that hides itself when the call has no time left for it', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000 })
  const page = await acting.open(HIDES)
  const looks = await beforeLook(t, page, () => {})
  await afterScroll(t, page, () => {
    // The engine reads this from now on. The call itself ends much later, so a slow computer still gets the answer.
    t.mock.getter(Job.prototype, 'remainingMs', () => 50)
  })
  const { message } = await acting.fails(400, 'bad_request', CLICK)
  assert.equal(message, TOO_LITTLE_TIME)
  assert.equal(looks(), 0)
  assert.ok(await isOpen(acting), 'the tab is open')
})

test('an element that hides itself on a page that is busy right after is refused and the tab stays open', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000 })
  const page = await acting.open(whenSeen(`go.style.display = 'none'`))
  // Longer than the call has.
  const looks = await busyAtLook(t, page, 7_000)
  const { message } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs: 6_000 })
  assert.equal(message, HIDDEN_OR_MOVING)
  assert.equal(looks(), 1)
  assert.ok(await isOpen(acting), 'the tab is open')
})

test('an element that hides itself on a page that is busy for a moment is refused as one that is not visible', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000, lookMs: 10_000 })
  const page = await acting.open(whenSeen(`go.style.display = 'none'`))
  const looks = await busyAtLook(t, page, 300)
  const { message } = await acting.fails(400, 'bad_request', CLICK)
  assert.match(message, /is not visible/)
  assert.equal(looks(), 1)
})

for (const [what, atLook, status, code, reason, stays] of [
  ['is refused as one that does not stop moving when the look at it fails', () => Promise.reject(new Error('No answer')), 400, 'bad_request', /^The element does not stop moving/, true],
  // The browser says of an element that is not in the page that it is not visible.
  ['is not found when the page removes it at the look', (page) => page.evaluate(`document.getElementById('go').remove()`), 404, 'element_not_found', /does not have this element/, true],
  ['is refused as one that is not visible when the page hides it at the look', (page) => page.evaluate(`document.getElementById('go').style.display = 'none'`), 400, 'bad_request', /is not visible/, true],
  ['is answered with the closed tab when the user closes it at the look', (page) => page.close(), 404, 'tab_not_found', /was closed/, false],
  ['is answered with the closed tab when the page crashes at the look', crash, 404, 'tab_not_found', /was closed/, false],
] satisfies Array<[string, (page: Page, protocol: CDPSession) => Promise<unknown>, number, string, RegExp, boolean]>) {
  test(`an element that keeps moving ${what}`, async (t) => {
    // What the test does at the look takes its time on a slow computer, so the look gets more than it needs.
    const acting = await startActing(t, { readyMs: 1_000, lookMs: 10_000 })
    const page = await acting.open(whenSeen(MOVES_EACH_FRAME))
    const protocol = await page.context().newCDPSession(page)
    const looks = await beforeLook(t, page, () => atLook(page, protocol))
    const { message } = await acting.fails(status, code, CLICK)
    assert.match(message, reason)
    assert.equal(looks(), 1)
    assert.equal(await isOpen(acting), stays, 'whether the tab is open')
  })
}

test('an element that keeps moving on a page that gets busy is refused before the call ends and the tab stays open', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000 })
  const page = await acting.open(whenSeen(MOVES_EACH_FRAME))
  const busy = await busyPage(t, page)
  await afterScroll(t, page, busy.begin)
  const timeoutMs = 20_000
  const began = performance.now()
  // The page is busy until after the answer, so a question without a limit would take all of the call.
  const { message, tabId } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs })
  const ms = performance.now() - began
  t.diagnostic(`answered after ${Math.round(ms)} ms`)
  assert.deepEqual([message, tabId], [HIDDEN_OR_MOVING, acting.tabId])
  assert.ok(ms < timeoutMs, `answered after ${ms} ms`)
  await busy.end()
  assert.ok((await acting.content()).elements.some(({ name }) => name === 'Go'))
})

for (const [what, isFreed] of [
  ['and answers again soon after the end of the call is refused and the tab stays open', true],
  ['and does not answer after the end of the call is refused and the error says that the tab was closed', false],
] as const) {
  test(`an element that keeps moving on a page that gets busy when the call has little time left ${what}`, async (t) => {
    // The question whether the element is still there may take all that the call has left.
    const acting = await startActing(t, { readyMs: 1_000, lookMs: 10_000 })
    const page = await acting.open(whenSeen(MOVES_EACH_FRAME))
    const busy = await busyPage(t, page)
    const job = watchJobs(t)
    await afterScroll(t, page, async () => {
      busy.begin()
      await sleep(job().remainingMs - 1_000)
    })
    let endedAt = 0
    endCallAtRestore(t, page, job, () => {
      endedAt = performance.now()
      // The engine waits for the page for 2 s here.
      if (isFreed) setTimeout(() => void busy.end(), 300)
    })
    const { message, tabId } = await acting.fails(400, 'bad_request', CLICK, { timeoutMs: 6_000 })
    t.diagnostic(`answered ${Math.round(performance.now() - endedAt)} ms after the end of the call`)
    const closed = `${TOO_LITTLE_TIME} The page did not answer after that and the tab was closed. Open the page again first.`
    assert.deepEqual([message, tabId], isFreed ? [TOO_LITTLE_TIME, acting.tabId] : [closed, undefined])
    assert.equal(await isOpen(acting), isFreed, 'whether the tab is open')
    if (isFreed) assert.ok((await acting.content()).elements.some(({ name }) => name === 'Go'))
  })
}

test('an element that keeps moving is not found when the page removes its frame at the look', async (t) => {
  const acting = await startActing(t, { readyMs: 1_000, lookMs: 10_000 })
  // As large as the window, so that the box in the frame is as far from the mouse as on a page of its own.
  const page = await acting.open(given(`<iframe src="${whenSeen(MOVES_EACH_FRAME)}" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0"></iframe>`))
  await waitFor('the frame', () => page.frames()[1]?.evaluate<boolean>(`document.readyState === 'complete' && document.getElementById('go') !== null`))
  const ref = await acting.ref('button', 'Go')
  const looks = await beforeLook(t, page, () => page.evaluate(`document.querySelector('iframe').remove()`))
  await acting.fails(404, 'element_not_found', [{ type: 'click', ref }])
  assert.equal(looks(), 1)
  assert.ok(await isOpen(acting), 'the tab is open')
})

test('a button far down in a frame of another site is scrolled to and clicked', async (t) => {
  const acting = await startActing(t)
  const address = acting.site.url.replace('127.0.0.1', 'localhost') + given(`${'<p>One line of the terms.</p>'.repeat(60)}${button()}<p>End</p>`)
  const path = given(`<div style="height: 20px"></div><iframe src="${address}" width="500" height="260"></iframe><div style="height: 1500px"></div>`)
  for (const type of ['click', 'scroll']) {
    await t.test(type, async () => {
      const page = await acting.openNext(path)
      const frame = await waitFor('the frame', async () => {
        const inner = page.frames()[1]
        return (await inner?.evaluate<boolean>(`document.readyState === 'complete' && document.getElementById('go') !== null`)) ? inner : null
      })
      await acting.act([{ type, ref: await acting.ref('button', 'Go') }])
      const [clicks, top, height] = await frame.evaluate<[string | null, number, number]>(
        `(() => { const go = document.getElementById('go'); return [go.dataset.clicks ?? null, go.getBoundingClientRect().top, innerHeight] })()`,
      )
      assert.equal(clicks, type === 'click' ? '1' : null)
      assert.ok(top >= 0 && top < height, `top ${top} of ${height}`)
    })
  }
})
