// Writes a capture into the folder that the user chose. Neither the agent nor the page has a say in the path.
import { promises } from 'node:fs'
import { join } from 'node:path'
import { seconds, ToolError } from './failures.ts'
import type { Visible } from './page-text.ts'

export type Format = 'pdf' | 'png'

/** All file calls of one capture together have 30 seconds. The last 5 are kept to remove a file that was begun. */
const WRITE_MS = 25_000
const REMOVE_MS = 5_000
const MAX_TRIES = 3
const CHARACTERS = 'abcdefghijklmnopqrstuvwxyz0123456789'

const ANOTHER = 'start `tabganger mcp` with another folder after `--capture-dir`'
const NO_FILE = 'No file was written.'

interface Capture {
  folder: string
  tab: string
  format: Format
  bytes: Uint8Array
  visible: Visible
}

interface Opened {
  writeFile(bytes: Uint8Array): Promise<void>
  close(): Promise<void>
}

interface Files {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
  open(path: string, flags: string, mode: number): Promise<Opened>
  unlink(path: string): Promise<void>
}

/** A test can put in its own. */
interface Parts {
  characters?: () => string
  files?: Files
  writeMs?: number
  removeMs?: number
}

/** Returns the full path of the new file. Fails with a ToolError and then leaves no file, or names the one that may be left. */
export async function saveCapture(
  { folder, tab, format, bytes, visible }: Capture,
  { characters = sixCharacters, files = promises, writeMs = WRITE_MS, removeMs = REMOVE_MS }: Parts = {},
): Promise<string> {
  const time = `${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}Z`
  let path = ''
  let isOpening = false
  let opened: Opened | undefined
  let isOver = false

  /** Never replaces a file that is there. */
  const open = async (): Promise<Opened> => {
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      path = join(folder, `${time}_${tab}_${characters()}.${format}`)
      try {
        return await files.open(path, 'wx', 0o600)
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error
      }
    }
    throw new ToolError(`The names for the file in the folder ${visible(folder)} are taken. ${NO_FILE} Try again.`)
  }

  const write = async (): Promise<void> => {
    await files.mkdir(folder, { recursive: true, mode: 0o700 })
    if (isOver) return
    isOpening = true
    const file = await open().finally(() => (isOpening = false))
    if (isOver) {
      // The agent has been told that this file may be there, so nothing is left to say when this fails.
      await Promise.allSettled([files.unlink(path), file.close()])
      return
    }
    opened = file
    await file.writeFile(bytes)
    await file.close()
  }

  try {
    await within(write(), writeMs)
    return path
  } catch (error) {
    isOver = true
    if (error instanceof ToolError) throw error
    const isLeft = opened === undefined ? isOpening : await within(files.unlink(path), removeMs).then(() => false, () => true)
    // The error is told already. Closing waits for a write that hangs, so nothing waits for it.
    opened?.close().catch(() => {})
    const end = isLeft ? `The unfinished file ${visible(path)} may still be there. Tell the user to remove it.` : NO_FILE
    throw new ToolError(`${whatFailed(error, visible(folder), writeMs)} ${end}`)
  }
}

/** The name is no secret and a file that is there is never replaced, so these do not have to be hard to guess. */
function sixCharacters(): string {
  return Array.from({ length: 6 }, () => CHARACTERS[Math.floor(Math.random() * CHARACTERS.length)]).join('')
}

class TooLate extends Error {}

async function within(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TooLate()), ms)
  })
  try {
    await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

function whatFailed(error: unknown, folder: string, ms: number): string {
  if (error instanceof TooLate) return `The folder ${folder} did not answer in ${seconds(ms)}. Tell the user to look whether its disk is connected.`
  const code = codeOf(error)
  switch (code) {
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return `Tabganger can't write to the folder ${folder}. Tell the user to allow it or to ${ANOTHER}.`
    case 'ENOSPC':
    case 'EDQUOT':
      return `There is no space left for the file in the folder ${folder}. Tell the user to make room there.`
    case 'EEXIST':
    case 'ENOTDIR':
      return `The path ${folder} is not a folder or leads through a file. Tell the user to ${ANOTHER}.`
    default:
      return `The file could not be written to the folder ${folder} (${code}). Tell the user to look at the folder or to ${ANOTHER}.`
  }
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown error'
}
