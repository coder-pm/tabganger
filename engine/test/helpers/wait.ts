import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

/** Waits until the check returns something truthy and returns it. */
export async function waitFor<T>(
  what: string,
  check: () => T | Promise<T>,
  timeoutMs = 20_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Command lines of all running processes that mention the text. */
export function processesWith(text: string): string[] {
  return processLines('pid=,args=').filter((line) => line.includes(text))
}

function processLines(columns: string): string[] {
  return execFileSync('ps', ['-axww', '-o', columns], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')
}

/**
 * Fails when a process that mentions the folder is left. The helper for crash reports of a browser has the folder in its
 * command and ends by itself a moment after its browser, so it gets that moment. Every other process has to be gone.
 */
export async function assertNoneLeft(folder: string): Promise<void> {
  assert.deepEqual(
    processesWith(folder).filter((line) => !line.includes('crashpad_handler')),
    [],
  )
  await waitFor('the end of the helper for crash reports', () => processesWith(folder).length === 0, 5_000)
}

/**
 * Main processes of browsers whose profile folder is inside the given folder. A child that a browser
 * has just forked shows the browser's command line until it starts its helper. It is not a browser.
 */
export function browsersIn(folder: string): string[] {
  const candidates = processLines('pid=,ppid=,args=')
    .filter((line) => line.includes(`--user-data-dir=${folder}`) && !line.includes(' --type='))
    .map((line) => {
      const [pid, parent, ...command] = line.trim().split(/\s+/)
      return { line, pid, parent, command: command.join(' ') }
    })
  return candidates
    .filter((child) => !candidates.some(({ pid, command }) => pid === child.parent && command === child.command))
    .map(({ line }) => line)
}
