import type { TestContext } from 'node:test'
import { Job } from '../../src/jobs.ts'
import { onCleanup } from './cleanup.ts'
import type { Page } from './user.ts'

/** Returns what gives the job of the call that has last asked how much time it has left. */
export function watchJobs(t: TestContext): () => Job {
  const { get } = Object.getOwnPropertyDescriptor(Job.prototype, 'remainingMs') as { get: (this: Job) => number }
  let last: Job | undefined
  const note = (job: Job): number => {
    last = job
    return get.call(job)
  }
  t.mock.getter(Job.prototype, 'remainingMs', function (this: Job) {
    return note(this)
  })
  return () => {
    if (!last) throw new Error('no call has asked for its time')
    return last
  }
}

export interface Busy {
  /** From now on the page answers nothing. */
  begin: () => void
  /** The page answers again, first what it was asked in the meantime. */
  end: () => Promise<void>
}

/** Makes a page busy for as long as a test needs it. */
export async function busyPage(t: TestContext, page: Page): Promise<Busy> {
  const protocol = await page.context().newCDPSession(page)
  const end = async (): Promise<void> => {
    await protocol.send('Runtime.terminateExecution')
  }
  // Fails when the tab is gone by then.
  onCleanup(t, () => end().catch(() => {}))
  return {
    begin: () => {
      page.evaluate('for (;;);').catch(() => {})
    },
    end,
  }
}

/**
 * Holds the engine up when it ends the recording that keeps the tab drawing, until the time of the call is up. That is
 * after the last action and before the engine waits for what is left of it. `after` runs then.
 */
export function endCallAtRestore(t: TestContext, page: Page, job: () => Job, after: () => void = () => {}): void {
  const context = page.context()
  const open = context.newCDPSession.bind(context)
  t.mock.method(context, 'newCDPSession', async (...args: Parameters<typeof open>) => {
    const protocol = await open(...args)
    const [send, detach] = [protocol.send.bind(protocol) as (...args: unknown[]) => Promise<unknown>, protocol.detach.bind(protocol)]
    let isRecording = false
    protocol.send = ((...args: unknown[]) => {
      if (args[0] === 'Page.startScreencast') isRecording = true
      return send(...args)
    }) as typeof protocol.send
    protocol.detach = () => {
      if (isRecording) {
        // The engine runs in this process. Its clock for the call goes off right after this.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, job().remainingMs + 10)
        after()
      }
      return detach()
    }
    return protocol
  })
}
