import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError } from '../../src/api/errors.ts'
import { Job, JobQueue } from '../../src/jobs.ts'

const NEVER = new Promise<never>(() => {})
const caller = (): AbortSignal => new AbortController().signal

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
