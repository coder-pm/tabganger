// A real engine process whose browser is a fake. The first argument is the JSON of the overrides,
// the rest are the engine's own arguments. TEST_BROWSER picks how the fake behaves. The options of
// each launch go to stderr as one line of JSON.
import { setTimeout as sleep } from 'node:timers/promises'
import type { RunOverrides } from '../../src/run.ts'
import { runEngine } from '../../src/run.ts'
import { FakeDriver } from './fake-driver.ts'

const [overrides = '{}', ...argv] = process.argv.slice(2)
const driver = new FakeDriver()
driver.beforeLaunch = async () => {
  process.stderr.write(`launch ${JSON.stringify(driver.launches.at(-1))}\n`)
  if (process.env.TEST_BROWSER === 'slow') await sleep(300)
}
driver.onLaunch = (session) => {
  switch (process.env.TEST_BROWSER) {
    case 'stuck':
      session.stuck = true
      session.unkillable = true
      break
    case 'late':
      session.unkillable = true
      session.close = async () => {
        await sleep(1_800)
        session.end()
      }
      break
    case 'broken':
      session.close = () => Promise.reject(new Error('secret-in-message'))
      break
    case 'crash':
      setTimeout(() => {
        throw new Error('secret-in-message')
      }, 100)
      break
    case 'console':
      console.log('a stray line')
      break
  }
}
runEngine(argv, { ...(JSON.parse(overrides) as RunOverrides), createDriver: () => driver })
