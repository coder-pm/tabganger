import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanEnvironment } from '../../src/environment.ts'

test('debug switches are removed whatever their case and the rest stays', () => {
  const removed = [
    'DEBUG',
    'debug',
    'DEBUG_FILE',
    'PWDEBUG',
    'PW_DEBUG_CONTROLLER_HEADLESS',
    'PLAYWRIGHT_DOWNLOAD_HOST',
    'Playwright_Browsers_Path',
    'NODE_DEBUG',
    'NODE_DEBUG_NATIVE',
    'NODE_OPTIONS',
    'SSLKEYLOGFILE',
    'sslkeylogfile',
    'CHROME_LOG_FILE',
    'CHROME_HEADLESS',
    'GOOGLE_API_KEY',
    'GOOGLE_DEFAULT_CLIENT_ID',
    'GOOGLE_DEFAULT_CLIENT_SECRET',
  ]
  const kept = { PATH: '/bin', HOME: '/home/a', DEBUGGER: '1', MY_DEBUG: '1', PWD: '/', LANG: 'C', NODE_ENV: 'x' }
  const environment: NodeJS.ProcessEnv = { ...kept }
  for (const name of removed) environment[name] = '1'
  cleanEnvironment(environment)
  assert.deepEqual(environment, kept)
})
