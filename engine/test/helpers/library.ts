import { BROWSERS_DIR } from './environment.ts'

/**
 * The browser library, for a test that needs it itself. It reads the folder of its browsers from the environment
 * once, at its first import. A test can be ahead of the first engine, which sets that folder too. A test whose
 * engine has another folder names it.
 */
export function loadLibrary(browsersDir = BROWSERS_DIR): Promise<typeof import('patchright')> {
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir
  return import('patchright')
}
