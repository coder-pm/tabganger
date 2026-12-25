import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { startMcp } from '../helpers/mcp-client.ts'
import { play } from '../helpers/played-engine.ts'
import { pickPort } from '../helpers/ports.ts'
import { startTerminal } from '../helpers/terminal-process.ts'

const MAIN = join(import.meta.dirname, '../../src/cli/main.ts')

/** The command as a user calls it, with no other variables of Tabganger than these. */
function doctor(env: Record<string, string>, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const kept = Object.entries(process.env).filter(([name]) => !/^TABGANGER_(URL|TOKEN)/.test(name))
  const child = spawn(process.execPath, [MAIN, 'doctor', ...args], { env: { ...Object.fromEntries(kept), ...env }, timeout: 20_000 })
  let [stdout, stderr] = ['', '']
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  return new Promise((resolve) => child.once('close', (status) => resolve({ status, stdout, stderr })))
}

test('doctor reaches a running engine, also by another name', async (t) => {
  const terminal = await startTerminal(t)
  await terminal.answers('profile create lab a', 'is there.')
  const file = join(terminal.dataDir, 'api-token')
  for (const host of ['127.0.0.1', 'localhost']) {
    const { status, stdout, stderr } = await doctor({ TABGANGER_URL: `http://${host}:${terminal.agent.port}`, TABGANGER_TOKEN_FILE: file })
    assert.deepEqual([status, stderr], [0, ''], stdout)
    assert.ok(stdout.includes(`\nToken: ok. It comes from the file ${file}, named in TABGANGER_TOKEN_FILE.\n`), stdout)
    assert.match(stdout, /\nAccess: ok\. Tabganger accepts the token\.\nEngine: version 0\.1\.0\nThis command: version 0\.1\.0\nBrowser: \w+.*\nProfiles:\n {2}\| lab a\n/)
    // Only a warning can follow the profiles. Which ones depends on whether this test runs in a container.
    assert.match(stdout, /\n {2}\| lab a\n(Warning: .*\n)*$/)
    assert.ok(!stdout.includes(TOKEN))
  }
  const wrong = await doctor({ TABGANGER_URL: `http://127.0.0.1:${terminal.agent.port}`, TABGANGER_TOKEN: 'x'.repeat(40) })
  assert.deepEqual([wrong.status, wrong.stderr], [1, ''])
  assert.match(wrong.stdout, /\nTabganger: ok\. .*\nAccess: failed\. This is not the token of that engine\./)
})

test('doctor fails when nothing listens and prints a text from outside in one line', async (t) => {
  const file = join(tempDir(t), 'a\x1b[2K\nb')
  writeFileSync(file, TOKEN)
  const { status, stdout, stderr } = await doctor({ TABGANGER_URL: `http://127.0.0.1:${pickPort()}`, TABGANGER_TOKEN_FILE: file })
  assert.deepEqual([status, stderr], [1, ''])
  assert.ok(stdout.includes('/a[ESC][2K⏎b, named in'), stdout)
  assert.match(stdout, /\nPort: failed\. Nothing listens there, .*\n$/)
})

test('a token file that is a pipe ends the checks and the tool call with an error', async (t) => {
  const file = join(tempDir(t), 'pipe')
  assert.equal(spawnSync('mkfifo', [file]).status, 0)
  const { status, stdout, stderr } = await doctor({ TABGANGER_URL: 'http://127.0.0.1:1', TABGANGER_TOKEN_FILE: file })
  assert.deepEqual([status, stderr], [1, ''])
  const text = `The token file ${file}, named in TABGANGER_TOKEN_FILE, can't be read (not a file). Check that it is a file and that you may read it.`
  assert.ok(stdout.endsWith(`\nToken: failed. ${text}\n`), stdout)
  const client = await startMcp(t, { port: 1, env: { TABGANGER_TOKEN_FILE: file } })
  assert.equal(await client.fails('profiles'), `${text} Tell the user. They can run \`tabganger doctor\` here.`)
})

test('a token in the wrong place is in no output', async (t) => {
  const token = 'SECRET/token+0123456789-0123456789-0123456789'
  const swapped = { TABGANGER_URL: 'http://127.0.0.1:1', TABGANGER_TOKEN_FILE: token }
  const text = 'TABGANGER_TOKEN_FILE must hold the full path of the token file. Its value is not a full path. It is not shown here, because it may be the token itself. The token itself goes into TABGANGER_TOKEN.'
  const { status, stdout, stderr } = await doctor(swapped)
  assert.deepEqual([status, stderr], [1, ''])
  assert.ok(stdout.endsWith(`\nToken: failed. ${text}\n`), stdout)
  const client = await startMcp(t, { port: 1, env: swapped })
  assert.equal(await client.fails('profiles'), `${text} Tell the user. They can run \`tabganger doctor\` here.`)
  for (const command of ['doctor', 'mcp']) {
    const run = spawnSync(process.execPath, [MAIN, command, token], { encoding: 'utf8', timeout: 20_000 })
    assert.deepEqual([run.status, run.stdout], [2, ''])
    assert.ok(run.stderr.startsWith(`\`tabganger ${command}\` takes no words after it.\n`), run.stderr)
    assert.ok(!run.stderr.includes('SECRET'))
  }
})

test('doctor ends quietly when nobody reads its output any more', async (t) => {
  const played = await play(t, { status: 200, body: { version: '0.1.0', browser: { status: 'ready' }, profiles: [] } })
  const child = spawn(process.execPath, [MAIN, 'doctor'], { env: { ...process.env, TABGANGER_URL: `http://127.0.0.1:${played.port}`, TABGANGER_TOKEN: TOKEN } })
  child.stdout.destroy()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const status = await new Promise((resolve) => child.once('close', resolve))
  assert.deepEqual([status, stderr, played.asked.length], [0, '', 2])
})

test('doctor takes no options', async () => {
  const usage = spawnSync(process.execPath, [MAIN, 'help'], { encoding: 'utf8' }).stdout
  assert.match(usage, /\n {2}tabganger doctor /)
  for (const [word, reason] of [
    ['--port=1', 'There is no option --port.'],
    ['-v', 'There is no option -v.'],
    ['a\nb', '`tabganger doctor` takes no words after it.'],
  ] as const) {
    assert.deepEqual(await doctor({}, word), { status: 2, stdout: '', stderr: `${reason}\n\n${usage}` })
  }
})
