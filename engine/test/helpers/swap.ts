import { spawn } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { onCleanup } from './cleanup.ts'

const SWAP = `const { renameSync } = require('node:fs')
for (;;) {
  for (const [from, to] of [['d', 'x'], ['s', 'd'], ['d', 's'], ['x', 'd']]) renameSync(from, to)
}`

/**
 * Makes a folder that is by turns a real one, with a harmless file of this name, and a link to the
 * target. Another process swaps them until the test ends. Returns the path of the file.
 */
export function swapping(t: TestContext, folder: string, target: string, name: string): string {
  mkdirSync(join(folder, 'd'))
  writeFileSync(join(folder, 'd', name), 'harmless')
  symlinkSync(target, join(folder, 's'))
  const child = spawn(process.execPath, ['-e', SWAP], { cwd: folder, stdio: 'ignore' })
  onCleanup(t, async () => {
    const closed = new Promise((resolve) => child.once('close', resolve))
    child.kill('SIGKILL')
    await closed
  })
  return join(folder, 'd', name)
}
