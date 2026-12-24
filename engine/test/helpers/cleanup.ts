import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

type Task = () => void | Promise<void>
const tasks = new WeakMap<TestContext, Task[]>()

/** Runs after the test, newest first: a process must be gone before its folder is removed. */
export function onCleanup(t: TestContext, task: Task): void {
  const existing = tasks.get(t)
  if (existing) {
    existing.push(task)
    return
  }
  const list = [task]
  tasks.set(t, list)
  t.after(async () => {
    const errors: unknown[] = []
    for (const next of list.reverse()) {
      try {
        await next()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'cleanup failed')
  })
}

/** A folder that is removed after the test. */
export function tempDir(t: TestContext): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'tabganger-test-')))
  onCleanup(t, () => {
    chmodSync(folder, 0o700)
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return folder
}

/** Sets environment variables of this process for one test. */
export function setEnvironment(t: TestContext, variables: Record<string, string>): void {
  for (const [name, value] of Object.entries(variables)) {
    const before = process.env[name]
    process.env[name] = value
    onCleanup(t, () => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
}
