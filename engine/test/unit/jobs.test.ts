import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError } from '../../src/api/errors.ts'
import type { Happened } from '../../src/happenings.ts'
import { DEADLINE, FIXED_DEADLINE, Job, JobQueue, Line, unlessAborted } from '../../src/jobs.ts'

const NEVER = new Promise<never>(() => {})
const caller = (): AbortSignal => new AbortController().signal
/** For a job whose time is up while its queue is ending. */
const LATE = new ApiError('tab_not_found', 'late')

test('jobs run one after another in their order, also after a failed one', async () => {
  const queue = new JobQueue()
  const seen: string[] = []
  const run = (name: string, ms: number): Promise<void> => {
    const job = new Job(caller(), 5_000)
    return queue
      .run(job, async (step) => {
        seen.push(`${name} starts`)
        await step(() => sleep(ms))
        seen.push(`${name} ends`)
        if (name === 'b') throw new Error('failed')
      })
      .finally(() => job.end())
  }
  const results = await Promise.allSettled([run('a', 30), run('b', 5), run('c', 1)])
  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.deepEqual(seen, ['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends'])
})

test('the next job waits for what a job leaves for later and its caller does not', async () => {
  const queue = new JobQueue()
  const [first, second] = [new Job(caller(), 5_000), new Job(caller(), 5_000)]
  const seen: string[] = []
  const failed = queue.run(first, (_step, _signal, later) => {
    later(sleep(50).then(() => seen.push('the rest ends')))
    return Promise.reject(new Error('failed'))
  })
  const next = queue.run(second, () => Promise.resolve(seen.push('the next starts')))
  await assert.rejects(failed)
  assert.deepEqual(seen, [])
  await next
  assert.deepEqual(seen, ['the rest ends', 'the next starts'])
  for (const job of [first, second]) job.end()
})

test('the time in the queue counts and a job that never started leaves the running one alone', async () => {
  const queue = new JobQueue()
  const first = new Job(caller(), 5_000)
  const second = new Job(caller(), 30)
  let finish = (): void => {}
  const running = queue.run(first, (step) => step(() => new Promise<void>((resolve) => (finish = resolve))))
  let started = false
  await assert.rejects(
    queue.run(second, () => {
      started = true
      return Promise.resolve()
    }),
    { code: 'timeout' },
  )
  assert.equal(started, false)
  finish()
  await running
  first.end()
})

test('a job that ran out of time says what it was given for that and names timeoutMs without it', async () => {
  for (const [job, message] of [
    [new Job(caller(), 5), DEADLINE],
    [new Job(caller(), 5, FIXED_DEADLINE), FIXED_DEADLINE],
  ] as const) {
    await assert.rejects(new JobQueue().run(job, (step) => step(() => NEVER)), { code: 'timeout', message })
  }
})

test('a job that ran out of time starts no further step', async () => {
  const job = new Job(caller(), 20)
  let later = false
  const work = new JobQueue().run(job, async (step) => {
    await step(() => NEVER).catch(() => {})
    await step(() => {
      later = true
      return Promise.resolve()
    })
  })
  await assert.rejects(work, { code: 'timeout' })
  assert.equal(later, false)
})

test('closing the queue ends the running job and the waiting ones', async () => {
  const queue = new JobQueue()
  const jobs = [new Job(caller(), 5_000), new Job(caller(), 5_000)]
  const work = jobs.map((job) => queue.run(job, (step) => step(() => NEVER)))
  const ended = Promise.all(work.map((one) => assert.rejects(one, { code: 'tab_not_found' })))
  await sleep(5)
  queue.close(new ApiError('tab_not_found', 'gone'))
  await ended
  for (const job of jobs) job.end()
})

test('a queue that is ending answers with its reason and not with what a step says for itself', async () => {
  const reason = new ApiError('browser_ended', 'ended')
  for (const [what, settle] of [
    ['a value', () => Promise.resolve('done')],
    ['an error', () => Promise.reject(new Error('its own'))],
    ['nothing', () => NEVER],
  ] as Array<[string, () => Promise<unknown>]>) {
    const queue = new JobQueue()
    const job = new Job(caller(), 5_000)
    const ending = Promise.withResolvers<ApiError>()
    const go = Promise.withResolvers<void>()
    let isOver = false
    const work = queue.run(job, (step) => step(() => go.promise.then(settle)).finally(() => (isOver = true)))
    const ended = assert.rejects(work, (error) => error === reason, what)
    await sleep(5)
    queue.closing(ending.promise, LATE)
    go.resolve()
    await sleep(20)
    assert.equal(isOver, false, what)
    ending.resolve(reason)
    await ended
    job.end()
  }
})

test('a queue that is ending starts no further step and no waiting job', async () => {
  const queue = new JobQueue()
  const jobs = [new Job(caller(), 5_000), new Job(caller(), 5_000)]
  const ending = Promise.withResolvers<ApiError>()
  const started: string[] = []
  const start = (name: string) => (): Promise<void> => {
    started.push(name)
    return Promise.resolve()
  }
  const go = Promise.withResolvers<void>()
  const work = [
    queue.run(jobs[0] as Job, async (step) => {
      await go.promise
      await step(start('a step'))
    }),
    queue.run(jobs[1] as Job, (step) => step(start('a waiting job'))),
  ]
  const ended = Promise.all(work.map((one) => assert.rejects(one, { code: 'browser_ended' })))
  await sleep(5)
  queue.closing(ending.promise, LATE)
  go.resolve()
  await sleep(20)
  ending.resolve(new ApiError('browser_ended', 'ended'))
  await ended
  assert.deepEqual(started, [])
  for (const job of jobs) job.end()
})

test('a job whose time is up does not wait for the reason of a queue that is ending', async () => {
  const queue = new JobQueue()
  const job = new Job(caller(), 40)
  const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const work = queue.run(job, (step) =>
    step(() => {
      begun.resolve()
      return go.promise
    }),
  )
  const ended = assert.rejects(work, (error) => error === LATE)
  // Without a timer, so that the time of the job can't be up here, however slow the computer is.
  await begun.promise
  assert.equal(job.signal.aborted, false)
  queue.closing(NEVER, LATE)
  go.resolve()
  await ended
})

test('a job whose client leaves does not wait for the reason of a queue that is ending', async () => {
  const queue = new JobQueue()
  const client = new AbortController()
  const job = new Job(client.signal, 5_000)
  const left = new Error('the client left')
  const ended = assert.rejects(queue.run(job, (step) => step(() => NEVER)), (error) => error === left)
  await sleep(5)
  queue.closing(NEVER, LATE)
  await sleep(5)
  client.abort(left)
  await ended
  job.end()
})

test('the signal of the work fires when the queue begins to end and the answer waits for the reason', async () => {
  const queue = new JobQueue()
  const job = new Job(caller(), 5_000)
  const ending = Promise.withResolvers<ApiError>()
  const reason = new ApiError('browser_ended', 'ended')
  let hasFired = false
  let isOver = false
  const work = queue.run(job, (step, signal) => {
    signal.addEventListener('abort', () => (hasFired = true))
    // Like a question to the user, which ends with the reason of its signal.
    return step(() => unlessAborted(NEVER, signal)).finally(() => (isOver = true))
  })
  const ended = assert.rejects(work, (error) => error === reason)
  await sleep(5)
  assert.equal(hasFired, false)
  queue.closing(ending.promise, LATE)
  assert.equal(hasFired, true)
  await sleep(20)
  assert.equal(isOver, false)
  ending.resolve(reason)
  await ended
  job.end()
})

test('an error from outside of a step becomes the reason of a queue that is ending and keeps what the call did', async () => {
  const reason = new ApiError('browser_ended', 'It ended.')
  const happened = { dialogs: [] } as unknown as Happened<object>
  const failed = new ApiError('page_changed', 'It changed.', { index: 1, results: [{}], happened, headless: true })
  for (const [what, fail, details] of [
    ['a plain error', () => new Error('its own'), {}],
    ['the reason of the signal', (signal) => signal.reason as Error, {}],
    // The tab that closes can itself be why the form could not go.
    ['a yes of the user that could not be used', () => new ApiError('approval_stale', 'Nothing was sent.'), {}],
    ['after a form', () => failed.afterSubmit(), { index: 1, results: [{}], happened, submitted: true }],
    ['after a request', () => failed.afterMaybeSending(), { index: 1, results: [{}], happened, mayHaveSent: true }],
  ] as Array<[string, (signal: AbortSignal) => Error, object]>) {
    const queue = new JobQueue()
    const job = new Job(caller(), 5_000)
    const go = Promise.withResolvers<void>()
    const work = queue.run(job, async (_step, signal) => {
      await go.promise
      throw fail(signal)
    })
    const ended = work.then(
      () => assert.fail(what),
      (error: unknown) => error as ApiError,
    )
    await sleep(5)
    queue.closing(sleep(20).then(() => reason), LATE)
    go.resolve()
    const error = await ended
    assert.equal(error.code, 'browser_ended', what)
    assert.ok(error.message.startsWith('It ended.'), what)
    assert.deepEqual(error.details, details, what)
    job.end()
  }
})

test('a reason that was known before the time of the job was up stays the answer', async () => {
  const reason = new ApiError('browser_ended', 'ended')
  for (const [what, end] of [
    ['closing', (queue) => queue.closing(Promise.resolve(reason), LATE)],
    ['close', (queue) => queue.close(reason)],
  ] as Array<[string, (queue: JobQueue) => void]>) {
    const queue = new JobQueue()
    const job = new Job(caller(), 40)
    const begun = Promise.withResolvers<void>()
    const work = queue.run(job, async (step) => {
      begun.resolve()
      // Outside of a step until the time is up.
      await unlessAborted(NEVER, job.signal).catch(() => {})
      await step(() => Promise.resolve())
    })
    const ended = assert.rejects(work, (error) => error === reason, what)
    // Without a timer, so that the time of the job can't be up here, however slow the computer is.
    await begun.promise
    assert.equal(job.signal.aborted, false)
    end(queue)
    await ended
    assert.equal(job.outOfTime?.code, 'timeout', what)
  }
})

test('a no of the user stays the answer of a queue that is ending', async () => {
  const queue = new JobQueue()
  const job = new Job(caller(), 5_000)
  const denied = new ApiError('approval_denied', 'no')
  const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const work = queue.run(job, async () => {
    begun.resolve()
    await go.promise
    throw denied
  })
  const ended = assert.rejects(work, (error) => error === denied)
  await begun.promise
  queue.closing(Promise.resolve(new ApiError('browser_ended', 'ended')), LATE)
  go.resolve()
  await ended
  job.end()
})

test('the first end of a queue counts', async () => {
  const ends = (code: 'browser_ended' | 'tab_not_found'): ApiError => new ApiError(code, 'ended')
  for (const end of [
    (queue: JobQueue) => {
      queue.close(ends('browser_ended'))
      queue.closing(Promise.resolve(ends('tab_not_found')), LATE)
    },
    (queue: JobQueue) => {
      queue.closing(sleep(20).then(() => ends('browser_ended')), LATE)
      queue.closing(Promise.resolve(ends('tab_not_found')), LATE)
    },
  ]) {
    const queue = new JobQueue()
    const jobs = [new Job(caller(), 5_000), new Job(caller(), 5_000)]
    const running = assert.rejects(queue.run(jobs[0] as Job, (step) => step(() => NEVER)), { code: 'browser_ended' })
    await sleep(5)
    end(queue)
    await running
    await assert.rejects(queue.run(jobs[1] as Job, (step) => step(() => Promise.resolve())), { code: 'browser_ended' })
    for (const job of jobs) job.end()
  }
})

test('a job that is over leaves no listener on the signals of its run', async (t) => {
  const queue = new JobQueue()
  const jobs = [1, 2, 3].map(() => new Job(caller(), 5_000))
  // Node keeps a signal with a listener for as long as the queue is there, so a tab would hold on to every call.
  const made: AbortSignal[] = []
  const any = AbortSignal.any.bind(AbortSignal)
  t.mock.method(AbortSignal, 'any', (signals: AbortSignal[]) => {
    made.push(any(signals))
    return made.at(-1)
  })
  const [first, second, third] = jobs as [Job, Job, Job]
  const good = queue.run(first, (step) => step(() => sleep(5)))
  const behind = queue.run(second, (step) => step(() => sleep(5)))
  const failed = queue.run(third, () => Promise.reject(new Error('its own')))
  await Promise.all([good, behind, assert.rejects(failed, /its own/)])
  // The queue is done with a job a moment after its answer.
  await sleep(5)
  for (const job of jobs) job.end()
  assert.equal(made.length, 6)
  assert.deepEqual(made.map((signal) => getEventListeners(signal, 'abort').length), [0, 0, 0, 0, 0, 0])
})

test('a line lets two works run and the next one when a place is free', async () => {
  const line = new Line(2)
  const step = <T>(work: () => Promise<T>): Promise<T> => work()
  const ends = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()
  const run = (name: string): Promise<void> =>
    line.run(step, () => new Promise((resolve, reject) => ends.set(name, { resolve, reject })))
  const [a, b] = ['a', 'b'].map(run)
  // Its job ends before its turn comes, which would be the next one.
  const gone = line.run(() => Promise.reject(new Error('gone')), () => Promise.reject(new Error('it ran')))
  const [c, d] = ['c', 'd'].map(run)
  await assert.rejects(gone, { message: 'gone' })
  await sleep(1)
  assert.deepEqual([...ends.keys()], ['a', 'b'])
  ends.get('a')?.resolve()
  await a
  await sleep(1)
  assert.deepEqual([...ends.keys()], ['a', 'b', 'c'])
  // A work that fails gives its place back too.
  ends.get('b')?.reject(new Error('failed'))
  await assert.rejects(b ?? Promise.resolve(), { message: 'failed' })
  await sleep(1)
  ends.get('c')?.resolve()
  ends.get('d')?.resolve()
  await Promise.all([c, d])
})

test('the clock of a job stands still while the user is asked', async () => {
  const job = new Job(caller(), 120)
  await sleep(40)
  assert.equal(await job.offTheClock(() => sleep(200).then(() => 'answered')), 'answered')
  assert.equal(job.signal.aborted, false)
  assert.ok(job.remainingMs > 20 && job.remainingMs <= 82, String(job.remainingMs))
  // What is left still counts, also when the question failed.
  await assert.rejects(job.offTheClock(() => Promise.reject(new Error('denied'))), { message: 'denied' })
  await sleep(110)
  assert.equal((job.signal.reason as ApiError).code, 'timeout')
  assert.equal(job.remainingMs, 0)
})

test('the clock of a job stands still until the last of two waits is over', async () => {
  const job = new Job(caller(), 60)
  await job.offTheClock(async () => {
    await job.offTheClock(() => sleep(10))
    await sleep(120)
  })
  assert.equal(job.signal.aborted, false)
  await sleep(90)
  assert.equal((job.signal.reason as ApiError).code, 'timeout')
})
