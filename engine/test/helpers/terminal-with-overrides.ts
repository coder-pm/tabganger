// Starts the engine like `tabganger start` does, with overrides that a user can't give. The first
// argument is their JSON, the rest are the options of the command. A missing browser is downloaded by
// itself, so it comes from TEST_DOWNLOAD_HOST or from nowhere and never from the network.
import { PatchrightDriver } from '../../src/browser/patchright.ts'
import type { StartOverrides } from '../../src/cli/start.ts'
import { start } from '../../src/cli/start.ts'

const [json = '{}', ...argv] = process.argv.slice(2)
const overrides = JSON.parse(json) as StartOverrides
const downloadHost = process.env.TEST_DOWNLOAD_HOST ?? 'http://127.0.0.1:9'
overrides.createDriver = (dirs) => new PatchrightDriver({ ...dirs, downloadHost })
if (start(argv, overrides) !== null) process.exitCode = 2
