// A real engine process that downloads its browser from TEST_DOWNLOAD_HOST.
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import { runEngine } from '../../src/run.ts'

const downloadHost = process.env.TEST_DOWNLOAD_HOST ?? ''
runEngine(process.argv.slice(2), { createDriver: (dirs) => new PatchrightDriver({ ...dirs, downloadHost }) })
