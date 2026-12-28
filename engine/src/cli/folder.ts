import { homedir } from 'node:os'
import { resolve } from 'node:path'

/** A leading `~` is the home folder, as in a shell. */
export function withHome(path: string, platform: NodeJS.Platform = process.platform): string {
  return path.replace(platform === 'win32' ? /^~(?=[/\\]|$)/ : /^~(?=\/|$)/, () => homedir())
}

/** The folder that a typed line names, read as a shell reads it. A fault when no folder can have that name here. */
export function typedFolder(text: string, platform: NodeJS.Platform = process.platform): { path: string } | { fault: 'character' | 'empty' | 'user' } {
  const typed = text.trim()
  if (/[\x00-\x1f\x7f]/.test(typed)) return { fault: 'character' }
  const [, , inQuotes] = /^(['"])(.*)\1$/su.exec(typed) ?? []
  // On Windows a backslash parts folders.
  const path = inQuotes ?? (platform === 'win32' ? typed : typed.replace(/\\(.?)/gsu, '$1'))
  // It would be the current folder.
  if (path === '') return { fault: 'empty' }
  const whole = withHome(path, platform)
  if (path.startsWith('~') && whole === path) return { fault: 'user' }
  return { path: resolve(whole) }
}
