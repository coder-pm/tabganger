// Tests of bin/tabganger.js and the built files. `npm run test:built` builds first and runs them.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { BROWSERS_DIR } from '../helpers/environment.ts'
import { pickPort } from '../helpers/ports.ts'
import { waitFor } from '../helpers/wait.ts'

const ENGINE = join(import.meta.dirname, '../..')
const BIN = join(ENGINE, 'bin/tabganger.js')
const VERSION = join(import.meta.dirname, '../helpers/node-version.ts')

function run(args: string[], version = '', bin = BIN): { status: number | null; stdout: string; stderr: string } {
  const command = [...(version === '' ? [] : ['--import', VERSION]), bin, ...args]
  const { status, stdout, stderr } = spawnSync(process.execPath, command, {
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, TEST_NODE_VERSION: version },
  })
  return { status, stdout, stderr }
}

test('an old Node.js is told which one is needed', () => {
  for (const version of ['18.19.0', '20.2.0', '9.11.2']) {
    for (const command of ['help', 'start']) {
      const stderr = `Tabganger needs Node.js 20.3 or later. This is Node.js ${version}.\n`
      assert.deepEqual(run([command], version), { status: 1, stdout: '', stderr })
    }
  }
  for (const version of ['20.3.0', '20.11.0', '23.9.0']) {
    const stderr = `The engine needs Node.js 24 or later. This is Node.js ${version}. \`tabganger mcp\` and \`tabganger doctor\` work with this version.\n`
    assert.deepEqual(run(['start', '--foreground'], version), { status: 1, stdout: '', stderr })
    assert.deepEqual(run(['--version'], version), { status: 0, stdout: '0.1.0\n', stderr: '' })
  }
})

test('without the built files the command says how to make them', (t) => {
  const folder = tempDir(t)
  mkdirSync(join(folder, 'bin'))
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
  copyFileSync(BIN, join(folder, 'bin/tabganger.js'))
  assert.deepEqual(run(['help'], '', join(folder, 'bin/tabganger.js')), {
    status: 1,
    stdout: '',
    stderr: 'The built files are missing. Run `npm run build` in the engine folder.\n',
  })
})

test('an error inside of the built files is shown as it is', (t) => {
  const folder = tempDir(t)
  mkdirSync(join(folder, 'bin'))
  mkdirSync(join(folder, 'dist/cli'), { recursive: true })
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
  writeFileSync(join(folder, 'dist/cli/main.js'), "import './gone.js'\n")
  copyFileSync(BIN, join(folder, 'bin/tabganger.js'))
  const { status, stderr } = run(['help'], '', join(folder, 'bin/tabganger.js'))
  assert.equal(status, 1)
  assert.match(stderr, /gone\.js/)
  assert.doesNotMatch(stderr, /npm run build/)
})

test('the built command answers like the sources', () => {
  assert.match(run(['help']).stdout, /^Usage:\n {2}tabganger start --foreground/)
  assert.deepEqual([run(['nonsense']).status, run([]).status], [2, 2])
  assert.deepEqual(run(['start', '--foreground']), {
    status: 2,
    stdout: '',
    stderr: 'Start Tabganger in a terminal window. It asks you there before a form or a post is sent.\n',
  })
})

test('the built doctor runs on every Node.js that the command takes', () => {
  // The token file is no file, so the checks end before the network.
  const child = spawnSync(process.execPath, ['--import', VERSION, BIN, 'doctor'], {
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, TEST_NODE_VERSION: '20.3.0', TABGANGER_URL: 'http://127.0.0.1:1', TABGANGER_TOKEN_FILE: '/dev/null' },
  })
  assert.deepEqual([child.status, child.stderr], [1, ''])
  assert.match(child.stdout, /^Address: ok\. .*\nToken: failed\. .*\n$/)
  assert.match(run(['start'], '20.3.0').stderr, / `tabganger mcp` and `tabganger doctor` work with this version\.\n$/)
})

test('the package holds the built command and no entry with the switches of the tests', () => {
  // Without scripts, because prepack would build into the folder that other tests use right now.
  const { stdout, stderr } = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ENGINE, encoding: 'utf8', timeout: 60_000 })
  const [pack] = JSON.parse(stdout || `"${stderr}"`) as Array<{ files: Array<{ path: string }> }>
  const files = pack?.files.map(({ path }) => path) ?? []
  assert.deepEqual(files.filter((path) => !path.startsWith('dist/')).sort(), ['bin/tabganger.js', 'package.json'])
  const built = readdirSync(join(ENGINE, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && path !== 'main.ts')
    .map((path) => `dist/${path.replace(/ts$/, 'js')}`)
  assert.deepEqual(built.filter((path) => !files.includes(path)), [])
  assert.ok(!files.includes('dist/main.js'))
  assert.ok(existsSync(join(ENGINE, 'dist/main.js')), 'the app still has its entry')

  const { name, private: isPrivate, bin, engines, scripts } = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8')) as Record<string, unknown>
  assert.deepEqual([name, isPrivate, bin, engines], ['tabganger-engine', true, { tabganger: 'bin/tabganger.js' }, { node: '>=20.3' }])
  assert.equal((scripts as Record<string, string>).prepack, 'npm run build')
})

const skip =
  process.platform !== 'linux'
    ? 'only the script command of Linux takes a command like this'
    : spawnSync('script', ['--version']).error
      ? 'the script command is missing'
      : false

test('the real command runs in a terminal and ends with stop', { skip }, async (t) => {
  const root = tempDir(t)
  const dataDir = join(root, 'data')
  // The command has no switch for another folder with the browser. The one of the tests is linked into
  // the data folder, so that nothing is downloaded.
  const browsers = join(dataDir, 'browsers')
  mkdirSync(browsers, { recursive: true })
  if (existsSync(BROWSERS_DIR)) {
    for (const name of readdirSync(BROWSERS_DIR)) if (/^(chromium|ffmpeg)-/.test(name)) symlinkSync(join(BROWSERS_DIR, name), join(browsers, name))
  }
  const port = pickPort()
  const command = [process.execPath, BIN, 'start', '--foreground', '--data-dir', dataDir, '--port', String(port)]
  const child = spawn('script', ['-qec', command.map((part) => `'${part}'`).join(' '), '/dev/null'])
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })))
  onCleanup(t, async () => {
    child.kill('SIGKILL')
    await exited
  })
  let screen = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (screen += chunk))
  await waitFor('the start', () => screen.includes('Leave this window open.'))
  for (const line of ['Tabganger 0.1.0', `Data folder: ${dataDir}`, `API: http://127.0.0.1:${port}/v1`, `Token file: ${dataDir}/api-token`]) {
    assert.ok(screen.includes(`${line}\r\n`), screen)
  }
  if (existsSync(BROWSERS_DIR)) assert.doesNotMatch(screen, /download/)
  child.stdin.write('stop\n')
  assert.deepEqual(await exited, { code: 0, signal: null })
  assert.match(screen, /Tabganger is stopping\. It closes its browsers first\.\r\n$/)
  assert.equal(existsSync(join(dataDir, 'engine.pid')), false)
})
