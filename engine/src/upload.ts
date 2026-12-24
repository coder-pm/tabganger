import { access, constants, realpath, stat } from 'node:fs/promises'
import { ApiError } from './api/errors.ts'
import { isInside } from './capture.ts'

export interface UploadFile {
  /** Without any links in it. */
  path: string
  size: number
  modifiedMs: number
}

/**
 * Checks a file an agent wants to upload. An agent could send any file to a page of its own and read
 * it there, so the user is asked about each one after this.
 */
export async function checkUpload(path: string, dataDir: string, maxBytes: number): Promise<UploadFile> {
  const real = await realpath(path).catch(() => null)
  if (real === null) throw refused('There is no file at this path. Check the path and try again.')
  // The logins are in there.
  if (await isInside(real, dataDir)) {
    throw refused('The file is in the data folder of the engine. Files in there are never uploaded. Choose another file.')
  }
  const { size, mtimeMs, isFile } = await stat(real).then(
    (found) => ({ size: found.size, mtimeMs: found.mtimeMs, isFile: found.isFile() }),
    () => ({ size: 0, mtimeMs: 0, isFile: false }),
  )
  if (!isFile) throw refused('The path is not a file. Send the path of one file.')
  if (size > maxBytes) {
    throw refused(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB. Choose a smaller one.`)
  }
  if (!(await access(real, constants.R_OK).then(() => true, () => false))) {
    throw refused('The engine can not read this file. Ask the user to check its permissions.')
  }
  return { path: real, size, modifiedMs: mtimeMs }
}

function refused(message: string): ApiError {
  return new ApiError('bad_request', message)
}
