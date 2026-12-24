// A real engine process in which a user logs in to the test site as soon as a browser opens.
// Prints "logged in" to stderr, so the test can send a signal at that moment.
import { runEngine } from '../../src/run.ts'
import type { LaunchOptions } from '../../src/browser/driver.ts'
import type { PatchrightSession } from '../../src/browser/patchright.ts'
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import { firstTab, logIn } from '../helpers/user.ts'

class LoginDriver extends PatchrightDriver {
  override async launch(options: LaunchOptions): Promise<PatchrightSession> {
    const session = await super.launch(options)
    void logIn(firstTab(session.context), process.env.TEST_SITE_URL ?? '', 'a@example.com').then(() => {
      process.stderr.write('logged in\n')
    })
    return session
  }
}

runEngine(process.argv.slice(2), { createDriver: (dirs) => new LoginDriver(dirs) })
