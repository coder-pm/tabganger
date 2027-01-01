import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import type { BrowserType } from 'patchright'
import { InstallProgress } from '../../src/browser/install.ts'
import type { LaunchOptions } from '../../src/browser/driver.ts'
import { LaunchError } from '../../src/browser/driver.ts'
import { chromePath, launchFailure, launchSettings, parseBrowserPid, parseHelperPids, PatchrightDriver, reserveFile } from '../../src/browser/patchright.ts'
import type { BrowserKind } from '../../src/profiles.ts'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'
import { loadLibrary } from '../helpers/library.ts'
import { captureLog } from '../helpers/log.ts'
import { waitFor } from '../helpers/wait.ts'

function progressOf(chunks: string[]): number[] {
  const values: number[] = []
  const progress = new InstallProgress((fraction) => values.push(fraction))
  for (const chunk of chunks) progress.push(chunk)
  return values
}

const BROWSER = 'Downloading Chrome for Testing 161.0.8219.4 (playwright chromium v1260) from https://example.com/a.zip\n'
const FFMPEG = 'Downloading FFmpeg (playwright ffmpeg v1013) from https://example.com/b.zip\n'

test('only the browser file drives the progress', () => {
  const output = [
    BROWSER,
    '|■■■■                    |  10% of 127.8 MiB\n|■■■■■■',
    '■■                | 100% of 127.8 MiB\n',
    FFMPEG,
    '|■■                      |  40% of 1 MiB\n',
  ]
  assert.deepEqual(progressOf(output), [0.1, 1])
})

test('a retry of the browser file never moves the progress back', () => {
  const output = [BROWSER, '| 10% of 9 MiB\n', '| 40% of 9 MiB\n', BROWSER, '| 10% of 9 MiB\n', '| 50% of 9 MiB\n']
  assert.deepEqual(progressOf(output), [0.1, 0.4, 0.5])
})

test('a folder that holds another build or half of this one counts as missing', async (t) => {
  const browsersDir = tempDir(t)
  const otherBuild = join(browsersDir, 'chromium-1')
  mkdirSync(otherBuild)
  writeFileSync(join(otherBuild, 'INSTALLATION_COMPLETE'), '')
  const driver = new PatchrightDriver({ browsersDir, tmpDir: join(browsersDir, 'tmp') })
  assert.deepEqual(await driver.status(), { installed: false })

  // The build this driver needs, unpacked but without the marker that is written last.
  const { chromium } = await loadLibrary(browsersDir)
  const executable = chromium.executablePath()
  mkdirSync(dirname(executable), { recursive: true })
  writeFileSync(executable, '')
  assert.deepEqual(await driver.status(), { installed: false })
  const build = relative(browsersDir, executable).split(sep)[0] ?? ''
  writeFileSync(join(browsersDir, build, 'INSTALLATION_COMPLETE'), '')
  assert.deepEqual(await driver.status(), { installed: true })
})

test('the browser process is the one without a type', () => {
  const folder = '/tmp/data folder/profiles/p_aaaaaaaaaaaa'
  const ps = [
    `  11 13 /x/chrome --type=renderer --user-data-dir=${folder} --lang=en`,
    `  12 1 /x/chrome --user-data-dir=${folder}b about:blank`,
    `  13 1 /x/chrome --user-data-dir=${folder} about:blank`,
  ]
  assert.equal(parseBrowserPid(ps.join('\n'), folder), 13)
  assert.equal(parseBrowserPid(ps.slice(0, 2).join('\n'), folder), null)
})

test('the browser process is found when ps does not print the path as it is', () => {
  const folder = '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa'
  const line = (pid: number, path: string, rest = 'about:blank') => `  ${pid} 1 /x/chrome --user-data-dir=${path} ${rest}`
  for (const printed of ['/tmp/Zo\\303\\253', '/tmp/Zo??']) {
    const ps = [
      line(11, `${printed}/profiles/p_aaaaaaaaaaaa`, '--type=renderer'),
      line(12, `${printed}/profiles/p_bbbbbbbbbbbb`),
      line(13, `${printed}/profiles/p_aaaaaaaaaaaa`),
    ]
    assert.equal(parseBrowserPid(ps.join('\n'), folder), 13)
    // The same profile in a copied data folder. A guess could end the wrong browser.
    ps.push(line(14, '/tmp/copy/profiles/p_aaaaaaaaaaaa'))
    assert.equal(parseBrowserPid(ps.join('\n'), folder), null)
    ps.push(line(15, folder))
    assert.equal(parseBrowserPid(ps.join('\n'), folder), 15)
  }
})

for (const [what, folder, printed] of [
  ['the exact folder', '/tmp/data folder/profiles/p_aaaaaaaaaaaa', '/tmp/data folder/profiles/p_aaaaaaaaaaaa'],
  ['a folder that ps does not print as it is', '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa', '/tmp/Zo??/profiles/p_aaaaaaaaaaaa'],
] as const) {
  const line = (pid: number, parent: number | string, path: string = printed, rest = 'about:blank') =>
    `  ${pid} ${parent} /x/chrome --user-data-dir=${path} ${rest}`

  test(`a forked copy of the browser is not taken for the browser: ${what}`, () => {
    const browser = line(13, 1)
    const copy = line(14, 13)
    const helper = line(12, 13, printed, '--type=gpu-process')
    assert.equal(parseBrowserPid([helper, browser, copy].join('\n'), folder), 13)
    assert.equal(parseBrowserPid([helper, copy, browser].join('\n'), folder), 13)
    // The copy can fork once more before it starts the helper.
    assert.equal(parseBrowserPid([line(15, 14), copy, browser].join('\n'), folder), 13)
  })

  test(`a parent that is not a number does not hide the browser: ${what}`, () => {
    assert.equal(parseBrowserPid(line(13, '-'), folder), 13)
  })
}

test('two browsers with a similar folder give no process id', () => {
  const folder = '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa'
  const line = (pid: number, parent: number, data: string) =>
    `  ${pid} ${parent} /x/chrome --user-data-dir=${data}/profiles/p_aaaaaaaaaaaa about:blank`
  // Both were started by the same engine. Then one was started by the other.
  assert.equal(parseBrowserPid([line(13, 9, '/tmp/Zo??'), line(14, 9, '/tmp/copy')].join('\n'), folder), null)
  assert.equal(parseBrowserPid([line(13, 9, '/tmp/Zo??'), line(14, 13, '/tmp/copy')].join('\n'), folder), null)
})

test('a process that only has the flag in its arguments is not the browser', () => {
  const folder = '/tmp/data folder/profiles/p_aaaaaaaaaaaa'
  const program = '/tmp/browsers (1)/Chrome for Testing'
  const line = (pid: number, command: string) => `  ${pid} 1 ${command} --user-data-dir=${folder} x`
  const [search, browser, older] = [line(5, 'grep'), line(13, program), line(14, `${program} 2`)]
  assert.equal(parseBrowserPid([search, browser].join('\n'), folder, program), 13)
  assert.equal(parseBrowserPid([browser, search].join('\n'), folder, program), 13)
  assert.equal(parseBrowserPid(search, folder, program), null)
  assert.equal(parseBrowserPid(line(5, `grep ${program}`), folder, program), null)
  assert.equal(parseBrowserPid([search, line(13, `/bin/sh ${program}`)].join('\n'), folder, program), 13)
  // The name of the file goes on, or a sign of a pattern stands for another one.
  assert.equal(parseBrowserPid(line(5, `${program}2`), folder, program), null)
  assert.equal(parseBrowserPid(line(5, '/x/chromeA64'), folder, '/x/chrome.64'), null)
  // Which one it is can't be told.
  assert.equal(parseBrowserPid([search, browser].join('\n'), folder), null)
  assert.equal(parseBrowserPid([browser, older].join('\n'), folder, program), null)
})

test('the file of the browser is known when ps does not print its path as it is', () => {
  const file = '/tmp/Zo\u00eb/browsers/chrome'
  for (const printed of ['/tmp/Zo\u00eb', '/tmp/Zo\\303\\253', '/tmp/Zo??']) {
    const line = (pid: number, program: string) => `  ${pid} 1 ${program} --user-data-dir=${printed}/profiles/p_aaaaaaaaaaaa x`
    const ps = [line(5, 'grep'), line(6, `${printed}/other/browsers/chrome`), line(13, `${printed}/browsers/chrome`)]
    assert.equal(parseBrowserPid(ps.join('\n'), '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa', file), 13)
  }
})

test('the helper processes of a browser are those of its group that name its folder and a type', () => {
  const folder = '/tmp/data folder/profiles/p_aaaaaaaaaaaa'
  const line = (pid: number, group: number | string, { path = folder, type = ' --type=renderer', file = '/x/chrome' } = {}) =>
    `  ${pid} ${group} ${file}${type} --user-data-dir=${path} --lang=en`
  const find = (...lines: string[]) => parseHelperPids(lines.join('\n'), 13, folder)
  const browser = line(13, 13, { type: '' })
  const helper = line(14, 13)

  assert.deepEqual(find(browser, helper, line(15, 13, { type: ' --type=gpu-process', file: '/x/Helper (GPU)' })), [14, 15])
  assert.deepEqual(find('  14 13 /x/chrome --user-data-dir=' + folder + ' --type=renderer'), [14])
  assert.deepEqual(find(helper.replace(` --user-data-dir=${folder} --lang=en`, ` --user-data-dir=${folder}`)), [14])
  // The process of the browser itself, whatever its arguments are.
  assert.deepEqual(find(browser, line(13, 13)), [])
  // Another group: a program with the same arguments and a new browser of the same profile.
  assert.deepEqual(find(line(20, 20, { file: 'grep' }), line(21, 20), line(22, 1), line(23, 130), line(24, '-')), [])
  // The same group without a type.
  assert.deepEqual(find(line(14, 13, { type: '' })), [])
  // The same group with another folder or none.
  assert.deepEqual(find(line(14, 13, { path: '/tmp/data folder/profiles/p_bbbbbbbbbbbb' }), '  15 13 /x/other --type=renderer'), [])
  // The same profile in a copied data folder, alone and next to a process with the exact folder.
  assert.deepEqual(find(line(15, 13, { path: '/tmp/copy/profiles/p_aaaaaaaaaaaa' })), [])
  assert.deepEqual(find(helper, line(15, 13, { path: '/tmp/copy/profiles/p_aaaaaaaaaaaa' })), [14])
  // A path that only starts the same.
  assert.deepEqual(find(line(14, 13, { path: `${folder}b` }), line(15, 13, { path: `${folder}/sub` })), [])
  assert.deepEqual(find(), [])
})

test('the helper processes of a browser are found in its group when ps does not print the path as it is', () => {
  const folder = '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa'
  const line = (pid: number, group: number, path: string, type = ' --type=renderer') =>
    `  ${pid} ${group} /x/chrome${type} --user-data-dir=${path} --lang=en`
  for (const printed of ['/tmp/Zo\u00eb', '/tmp/Zo\\303\\253', '/tmp/Zo??']) {
    const own = `${printed}/profiles/p_aaaaaaaaaaaa`
    const ps = [
      line(13, 13, own, ''),
      line(14, 13, own),
      line(15, 13, own, ' --type=gpu-process'),
      line(16, 13, own, ''),
      line(17, 13, `${printed}/profiles/p_bbbbbbbbbbbb`),
      // A new browser of the same profile and a program with the same arguments, each in a group of its own.
      line(20, 20, own, ''),
      line(21, 20, own),
      line(22, 22, own),
    ]
    assert.deepEqual(parseHelperPids(ps.join('\n'), 13, folder), [14, 15])
  }
})

test('a process in the group of a browser with a type and another folder is not its helper', () => {
  const folder = '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa'
  const line = (path: string) => `  14 13 /x/chrome --type=renderer --user-data-dir=${path} --lang=en`
  for (const other of ['/tmp/Zo??/profiles/p_bbbbbbbbbbbb', '/tmp/Zo??/profiles/p_aaaaaaaaaaaab', '/tmp/Zo??/profiles/p_aaaaaaaaaaaa/sub']) {
    assert.deepEqual(parseHelperPids(line(other), 13, folder), [])
  }
})

test('the folder of the crash reports does not hide a browser or its helper process', () => {
  const folder = '/tmp/Zo\u00eb/profiles/p_aaaaaaaaaaaa'
  for (const printed of [folder, '/tmp/Zo??/profiles/p_aaaaaaaaaaaa']) {
    const line = (pid: number, parent: number, type = '') =>
      `  ${pid} ${parent} /x/chrome${type} --breakpad-dump-location=${printed}/Crashpad --user-data-dir=${printed} --lang=en`
    assert.equal(parseBrowserPid([line(14, 13, ' --type=renderer'), line(13, 1)].join('\n'), folder), 13)
    assert.deepEqual(parseHelperPids([line(13, 13), line(14, 13, ' --type=renderer')].join('\n'), 13, folder), [14])
  }
})

test('a browser process that is not found is logged', (t) => {
  let log = ''
  t.mock.method(process.stderr, 'write', (text: string) => {
    log += text
    return true
  })
  new PatchrightDriver({ browsersDir: '/tmp/none', tmpDir: '/tmp/none' }).kill('/tmp/none/profiles/p_aaaaaaaaaaaa', 'own')
  assert.match(log, /warn the browser process was not found profileId=p_aaaaaaaaaaaa\n/)
})

test('the browser gets exactly these settings', () => {
  const options: LaunchOptions = {
    userDataDir: '/tmp/data/profiles/p_aaaaaaaaaaaa',
    downloadsDir: '/tmp/downloads',
    sandbox: true,
    keychain: 'mock',
    headless: false,
    browser: 'own',
  }
  const { userDataDir, settings } = launchSettings(options, '/tmp/data/tmp/downloads-1')
  assert.equal(userDataDir, options.userDataDir)
  assert.deepEqual(settings, {
    headless: false,
    viewport: null,
    chromiumSandbox: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    colorScheme: null,
    reducedMotion: null,
    forcedColors: null,
    contrast: null,
    downloadsPath: '/tmp/data/tmp/downloads-1',
    args: [
      '--disk-cache-dir=/tmp/data/profiles/p_aaaaaaaaaaaa/cache',
      '--breakpad-dump-location=/tmp/data/profiles/p_aaaaaaaaaaaa/Crashpad',
      '--autofill-server-url=http://127.0.0.1:9/',
    ],
  })
  assert.deepEqual(launchSettings({ ...options, sandbox: false }, '/tmp/data/tmp/downloads-1').settings, {
    ...settings,
    chromiumSandbox: false,
  })
  assert.deepEqual(launchSettings({ ...options, keychain: 'system' }, '/tmp/data/tmp/downloads-1').settings, {
    ...settings,
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  })
  // Only when the library makes the first tab.
  assert.deepEqual(launchSettings(options, '/tmp/data/tmp/downloads-1', undefined, false, true).settings, {
    ...settings,
    args: [...(settings.args ?? []), '--no-startup-window'],
  })
  const windowless = {
    ...settings,
    headless: true,
    channel: 'chromium',
    args: [...(settings.args ?? []), '--screen-info={1440x900}'],
    ignoreDefaultArgs: ['--hide-scrollbars'],
  }
  assert.deepEqual(launchSettings({ ...options, headless: true }, '/tmp/data/tmp/downloads-1').settings, windowless)
  assert.deepEqual(launchSettings({ ...options, headless: true }, '/tmp/data/tmp/downloads-1', undefined, false, true).settings, windowless)
  assert.deepEqual(launchSettings({ ...options, headless: true, keychain: 'system' }, '/tmp/data/tmp/downloads-1').settings, {
    ...windowless,
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic', '--hide-scrollbars'],
  })
  assert.deepEqual(launchSettings({ ...options, headless: true }, '/tmp/data/tmp/downloads-1', 'Mozilla/5.0 Chrome/1').settings, {
    ...windowless,
    args: [...windowless.args, '--user-agent=Mozilla/5.0 Chrome/1'],
  })
  assert.deepEqual(launchSettings({ ...options, headless: true }, '/tmp/data/tmp/downloads-1', 'Mozilla/5.0 Chrome/1', true).settings, {
    ...windowless,
    userAgent: 'Mozilla/5.0 Chrome/1',
    args: [...windowless.args, '--user-agent=Mozilla/5.0 Chrome/1'],
  })

  // Google Chrome is started by its file. All the rest is the same.
  const executablePath = '/x/Google Chrome'
  const chromeSettings = (headless: boolean, startsQuietly: boolean): object =>
    launchSettings({ ...options, headless, browser: 'chrome' }, '/tmp/data/tmp/downloads-1', undefined, false, startsQuietly, executablePath).settings
  assert.deepEqual(chromeSettings(false, false), { ...settings, executablePath })
  assert.deepEqual(chromeSettings(false, true), { ...settings, executablePath, args: [...(settings.args ?? []), '--no-startup-window'] })
  const { channel, ...others } = windowless
  assert.equal(channel, 'chromium')
  for (const startsQuietly of [false, true]) assert.deepEqual(chromeSettings(true, startsQuietly), { ...others, executablePath })
})

test('Google Chrome is looked for at its usual place', () => {
  assert.equal(chromePath('darwin'), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  assert.equal(chromePath('linux'), '/opt/google/chrome/chrome')
  assert.equal(chromePath('win32'), null)
})

test('the browser process is found by the file of its kind', () => {
  const folder = '/tmp/data folder/profiles/p_aaaaaaaaaaaa'
  const own = '/tmp/browsers/chromium-1/chrome-linux64/chrome'
  for (const platform of ['darwin', 'linux'] as const) {
    const chrome = chromePath(platform)
    const ps = `  13 1 ${chrome} --user-data-dir=${folder} --no-startup-window`
    assert.equal(parseBrowserPid(ps, folder, chrome), 13)
    assert.equal(parseBrowserPid(ps, folder, own), null)
  }
})

test('a launch that fails without a screen has its own reason', () => {
  for (const [message, reason] of [
    // What Patchright makes of the message of the browser.
    ["browserType.launchPersistentContext: Target page, context or browser has been closed\nBrowser logs:\n\n║ Looks like you launched a headed browser without having a XServer running. ║\n║ Set either 'headless: true' or use 'xvfb-run <your-playwright-app>' before running Playwright. ║", 'no_display'],
    ['[1:1:ERROR:ui/ozone/platform/x11/ozone_platform_x11.cc:256] Missing X server or $DISPLAY', 'no_display'],
    ['Chromium sandboxing failed!', 'sandbox'],
    ['Target page, context or browser has been closed', 'unknown'],
  ] as const) {
    assert.equal(launchFailure(new Error(message)), reason)
  }
})

test('a profile folder that is not writable has its own reason', async (t) => {
  const browsersDir = tempDir(t)
  const userDataDir = join(browsersDir, 'profile')
  mkdirSync(userDataDir, { mode: 0o500 })
  onCleanup(t, () => chmodSync(userDataDir, 0o700))
  const driver = new PatchrightDriver({ browsersDir, tmpDir: join(browsersDir, 'tmp') })
  await assert.rejects(driver.launch({ userDataDir, downloadsDir: browsersDir, sandbox: true, keychain: 'mock', headless: false, browser: 'own' }), {
    reason: 'profile_not_writable',
  })
})

test('a download gets a number when its name is taken', async (t) => {
  const folder = tempDir(t)
  const names = []
  for (let n = 0; n < 3; n++) names.push(basename(await reserveFile(folder, 'report.txt')))
  assert.deepEqual(names, ['report.txt', 'report (1).txt', 'report (2).txt'])
})

test('a long download name is cut to what a file name can hold', async (t) => {
  const folder = tempDir(t)
  const names = async (suggested: string): Promise<string[]> => {
    const files = [await reserveFile(folder, suggested), await reserveFile(folder, suggested)]
    return files.map((file) => basename(file))
  }
  // Three bytes for each character: 274 bytes in all.
  const invoice = '\u8acb\u6c42\u66f8'.repeat(30)
  assert.deepEqual(await names(`${invoice}.pdf`), [`${invoice.slice(0, 83)}.pdf`, `${invoice.slice(0, 82)} (1).pdf`])
  assert.deepEqual(await names(`${'a'.repeat(300)}.txt`), [`${'a'.repeat(251)}.txt`, `${'a'.repeat(247)} (1).txt`])
  // Four bytes and two code units for each character.
  assert.deepEqual(await names('\u{1f98a}'.repeat(80)), ['\u{1f98a}'.repeat(63), `${'\u{1f98a}'.repeat(62)} (1)`])
  assert.deepEqual(await names(`b.${'c'.repeat(300)}`), [`b.${'c'.repeat(253)}`, `b.${'c'.repeat(249)} (1)`])
})

test('a download name from a site can not leave the downloads folder', async (t) => {
  const folder = tempDir(t)
  for (const name of ['../../escape.txt', '..', '/etc/passwd', '.zshrc', '']) await reserveFile(folder, name)
  assert.equal(readdirSync(folder).length, 5)
  assert.ok(readdirSync(folder).every((name) => !name.startsWith('.')))
})

const HINTS = {
  brands: [],
  fullVersionList: [],
  uaFullVersion: '1',
  platform: 'Linux',
  platformVersion: '',
  architecture: 'x86',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
  formFactors: [],
}

interface Played {
  driver: PatchrightDriver
  /** The file of Google Chrome. What it holds is its version. */
  file: string
  /** Each start of a browser, with the version of its file and with the user agent that a profile gets. */
  starts: string[]
  /** The names of the folders in which a version was asked what it is. */
  askedIn: Map<string, string>
  folderOf: (name: string) => string
  /** Starts a profile without a window and returns the reason why that failed. It is `unknown` when its browser was started. */
  open: (name: string, browser?: BrowserKind) => Promise<string>
}

/**
 * A driver whose library starts no process. A browser that is asked what it is names the version of its file, after
 * `whileAsked` is done. A profile gets no browser, so its start always fails.
 */
async function playLibrary(
  t: TestContext,
  whileAsked: (version: string, played: Played) => unknown = () => {},
  options: { identityLimitMs?: number } = {},
): Promise<Played> {
  const dataDir = tempDir(t)
  const file = join(dataDir, 'chrome')
  writeFileSync(file, '1', { mode: 0o755 })
  // The library takes one folder of browsers for the whole process. An earlier test can have named it.
  const browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH ?? BROWSERS_DIR
  const driver = new PatchrightDriver({ browsersDir, tmpDir: join(dataDir, 'tmp'), chromePath: file, sendReadHints: () => true, ...options })
  const folderOf = (name: string): string => join(dataDir, 'profiles', name)
  const open = async (name: string, browser: BrowserKind = 'chrome'): Promise<string> => {
    const userDataDir = folderOf(name)
    mkdirSync(userDataDir, { recursive: true })
    const options: LaunchOptions = { userDataDir, downloadsDir: dataDir, sandbox: true, keychain: 'mock', headless: true, browser }
    const error: unknown = await driver.launch(options).catch((reason: unknown) => reason)
    assert.ok(error instanceof LaunchError)
    return error.reason
  }
  const played: Played = { driver, file, starts: [], askedIn: new Map(), folderOf, open }

  const { chromium } = await loadLibrary(browsersDir)
  type Settings = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>
  t.mock.method(chromium, 'launchPersistentContext', (folder: string, { executablePath, userAgent }: Settings) => {
    const version = executablePath === undefined ? 'own' : readFileSync(executablePath, 'utf8')
    if (folder.startsWith(folderOf(''))) {
      played.starts.push(`profile ${version} as ${userAgent}`)
      return Promise.reject(new Error('no browser'))
    }
    played.starts.push(`identity ${version}`)
    played.askedIn.set(version, basename(folder))
    const evaluate = async (): Promise<unknown> => {
      await whileAsked(version, played)
      return { userAgent: `HeadlessChrome/${version}`, hints: HINTS }
    }
    const page = { goto: () => Promise.resolve(), evaluate }
    return Promise.resolve({ pages: () => [page], on: () => {}, off: () => {}, close: () => Promise.resolve() })
  })
  return played
}

/** The folders whose browser was looked for to end it. No process runs in any of them, so each one is logged. */
const lookedFor = (log: string): string[] => [...log.matchAll(/ the browser process was not found profileId=(\S+)/g)].map(([, name = '']) => name)

test('a Google Chrome whose file changes while it is asked what it is starts with what the new file says', async (t) => {
  const { starts, open } = await playLibrary(t, (version, { file }) => {
    if (version === '1') writeFileSync(file, '22')
  })
  assert.equal(await open('work'), 'unknown')
  assert.deepEqual(starts, ['identity 1', 'identity 22', 'profile 22 as Chrome/22'])
})

test('a Google Chrome whose new file fails to say what it is starts without the answer of the old file', async (t) => {
  const log = captureLog(t)
  let hasFailed = false
  const { starts, open } = await playLibrary(t, (version, { file }) => {
    if (version === '1') writeFileSync(file, '22')
    else if (!hasFailed) {
      hasFailed = true
      throw new Error('no answer')
    }
  })
  assert.equal(await open('work'), 'unknown')
  // Without a user agent of its own the profile says HeadlessChrome, with the version that really runs.
  assert.deepEqual(starts.splice(0), ['identity 1', 'identity 22', 'profile 22 as undefined'])
  assert.deepEqual(log().match(/ warn .*/g), [' warn the user agent of a browser with a window was not read, pages see HeadlessChrome error=Error'])

  // The failed reading is not kept, so the next start asks again.
  assert.equal(await open('work'), 'unknown')
  assert.deepEqual(starts, ['identity 22', 'profile 22 as Chrome/22'])
})

test('a Google Chrome whose new file stays silent when it is asked ends the start', async (t) => {
  const log = captureLog(t)
  const { starts, askedIn, open } = await playLibrary(
    t,
    async (version, { file, askedIn }) => {
      if (version === '1') return writeFileSync(file, '22')
      // No process runs here. The silent browser ends when the driver looks for it to end it, as a real one does.
      await waitFor('the end of the silent browser', () => lookedFor(log()).includes(askedIn.get(version) ?? ''))
      throw new Error('the browser has ended')
    },
    { identityLimitMs: 1_000 },
  )
  assert.equal(await open('work'), 'chrome_no_answer')
  assert.deepEqual(starts, ['identity 1', 'identity 22'])
  assert.deepEqual(lookedFor(log()), [askedIn.get('22')])
})

test('a Google Chrome whose file changes each time it is asked is asked twice for one start', async (t) => {
  const { starts, open } = await playLibrary(t, (version, { file }) => writeFileSync(file, `${version}0`))
  assert.equal(await open('work'), 'unknown')
  assert.deepEqual(starts, ['identity 1', 'identity 10', 'profile 100 as Chrome/10'])
})

test('a Google Chrome that is gone after it was asked is missing', async (t) => {
  const { starts, open } = await playLibrary(t, (_, { file }) => rmSync(file))
  assert.equal(await open('work'), 'chrome_missing')
  assert.deepEqual(starts, ['identity 1'])
})

test('a start that is ended while Google Chrome is asked does not ask its new file', async (t) => {
  captureLog(t)
  const { starts, open } = await playLibrary(t, (_, { driver, file, folderOf }) => {
    writeFileSync(file, '22')
    driver.kill(folderOf('work'), 'chrome')
  })
  assert.equal(await open('work'), 'stopped')
  assert.deepEqual(starts, ['identity 1'])
})

test('an old file of Google Chrome that fails to say what it is leaves the answer of the new one', async (t) => {
  captureLog(t)
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  const { file, starts, open } = await playLibrary(t, (version) => {
    if (version !== '1') return undefined
    asked.resolve()
    return answer.promise
  })
  const first = open('work')
  await asked.promise
  writeFileSync(file, '22')
  await open('lab-a')
  assert.deepEqual(starts.splice(0), ['identity 1', 'identity 22', 'profile 22 as Chrome/22'])
  answer.reject(new Error('no answer'))
  await first
  await open('lab-b')
  assert.deepEqual(starts, ['profile 22 as Chrome/22', 'profile 22 as Chrome/22'])
})

test('the end of a start ends only the browsers of its kind that are asked what they are', async (t) => {
  const log = captureLog(t)
  const answer = Promise.withResolvers<void>()
  const asked = { own: Promise.withResolvers<void>(), 1: Promise.withResolvers<void>() }
  const { driver, starts, askedIn, folderOf, open } = await playLibrary(t, (version) => {
    asked[version as keyof typeof asked].resolve()
    return answer.promise
  })
  const openings = [open('lab-a', 'own'), open('work')]
  await Promise.all([asked.own.promise, asked[1].promise])
  driver.kill(folderOf('work'), 'chrome')
  assert.deepEqual(lookedFor(log()), ['work', askedIn.get('1')])
  answer.resolve()
  assert.deepEqual(await Promise.all(openings), ['unknown', 'stopped'])
  assert.deepEqual(starts.slice(2), ['profile own as Chrome/own'])
})

test('the end of a start looks for no browser that was asked earlier', async (t) => {
  const log = captureLog(t)
  const { driver, file, starts, folderOf, open } = await playLibrary(t, (version) => {
    if (version === '22') throw new Error('no answer')
  })
  for (const version of ['1', '22', '333']) {
    writeFileSync(file, version)
    await open('work')
  }
  assert.deepEqual(starts.filter((start) => start.startsWith('identity')), ['identity 1', 'identity 22', 'identity 333'])
  driver.kill(folderOf('work'), 'chrome')
  assert.deepEqual(lookedFor(log()), ['work'])
})

test('a file of Google Chrome with the time of the last one is asked when it is another file or has another size', async (t) => {
  const { file, starts, open } = await playLibrary(t)
  const time = new Date('2026-01-01T00:00:00Z')
  utimesSync(file, time, time)
  await open('work')
  assert.deepEqual(starts.splice(0), ['identity 1', 'profile 1 as Chrome/1'])

  // Another file of the same size.
  writeFileSync(`${file}.new`, '2', { mode: 0o755 })
  utimesSync(`${file}.new`, time, time)
  renameSync(`${file}.new`, file)
  await open('work')
  assert.deepEqual(starts.splice(0), ['identity 2', 'profile 2 as Chrome/2'])

  // The same file with another size.
  writeFileSync(file, '33')
  utimesSync(file, time, time)
  await open('work')
  assert.deepEqual(starts, ['identity 33', 'profile 33 as Chrome/33'])
})
