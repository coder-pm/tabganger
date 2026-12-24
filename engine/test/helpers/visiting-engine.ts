// A real engine process in which a user opens TEST_VISIT_URL as soon as a browser opens and then
// clicks TEST_CLICK, if it is set. Prints "visited" to stderr afterwards.
import type { LaunchOptions } from '../../src/browser/driver.ts'
import type { PatchrightSession } from '../../src/browser/patchright.ts'
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import { runEngine } from '../../src/run.ts'
import { firstTab } from './user.ts'

const { TEST_VISIT_URL = '', TEST_CLICK } = process.env

class VisitingDriver extends PatchrightDriver {
  override async launch(options: LaunchOptions): Promise<PatchrightSession> {
    const session = await super.launch(options)
    void (async () => {
      const page = firstTab(session.context)
      await page.goto(TEST_VISIT_URL)
      if (TEST_CLICK) await page.click(TEST_CLICK)
      process.stderr.write('visited\n')
    })()
    return session
  }
}

runEngine(process.argv.slice(2), { createDriver: (dirs) => new VisitingDriver(dirs) })
