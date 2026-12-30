import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { startTerminal, TerminalProcess } from '../helpers/terminal-process.ts'
import { waitFor } from '../helpers/wait.ts'
import { startSite } from '../site/server.ts'

const CLEAN = { code: 0, signal: null }
const MAIN = join(import.meta.dirname, '../../src/cli/main.ts')

/** The command as a user calls it, but without a terminal. */
function tabganger(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [MAIN, ...args], { encoding: 'utf8', timeout: 20_000 })
  return { status, stdout, stderr }
}

/** Lets an agent ask to rename the profile. Returns what comes of it. */
function askToRename(terminal: TerminalProcess, from: string, to: string, signal?: AbortSignal): Promise<number | string> {
  return terminal.agent.call('PATCH', `/profiles/${from}`, { body: { name: to }, ...(signal ? { signal } : {}) }).then(
    ({ status, body }) => (status === 200 ? 200 : (body as { error: { code: string } }).error.code),
    () => 'aborted',
  )
}

/** Longer than a question has to be on the screen before it can be allowed. */
const read = (): Promise<void> => sleep(1_100)

async function withProfiles(t: TestContext, ...names: string[]): Promise<TerminalProcess> {
  const terminal = await startTerminal(t)
  for (const name of names) await terminal.answers(`profile create ${name}`, `The profile ${name} is there.`)
  return terminal
}

test('the command has a help text, a version and an answer to every other word', () => {
  const help = tabganger('help')
  assert.deepEqual([help.status, help.stderr], [0, ''])
  assert.match(help.stdout, /^Usage:\n {2}tabganger start --foreground/)
  assert.deepEqual(tabganger('--version'), { status: 0, stdout: '0.1.0\n', stderr: '' })
  for (const args of [[], ['nonsense']]) assert.deepEqual(tabganger(...args), { status: 2, stdout: '', stderr: help.stdout })
})

test('start wants --foreground and a terminal', (t) => {
  const dataDir = join(tempDir(t), 'data')
  assert.deepEqual(tabganger('start'), {
    status: 2,
    stdout: '',
    stderr: 'The background engine is not built yet. Run `tabganger start --foreground` in a terminal window and leave it open.\n',
  })
  assert.deepEqual(tabganger('start', '--foreground', '--data-dir', dataDir), {
    status: 2,
    stdout: '',
    stderr: 'Start Tabganger in a terminal window. It asks you there before a form or a post is sent.\n',
  })
  assert.equal(existsSync(dataDir), false)
})

test('start takes no switch of the tests and no wrong value', () => {
  const usage = tabganger('help').stdout
  const port = 'The port must be a whole number from 1 to 65535.'
  const long = 'x'.repeat(300)
  for (const [options, reason] of [
    [['--approve=allow'], 'There is no option --approve.'],
    [['--no-browser-sandbox'], 'There is no option --no-browser-sandbox.'],
    [['--token-file=/tmp/x'], 'There is no option --token-file.'],
    [['--browsers-dir=/tmp/x'], 'There is no option --browsers-dir.'],
    [['--standalone'], 'There is no option --standalone.'],
    [['--terminal=false'], 'There is no option --terminal.'],
    [['--prot', '80'], 'There is no option --prot.'],
    [['-p', '80'], 'There is no option -p.'],
    [['--port=0'], port],
    [['--port=65536'], port],
    [['--port=70000'], port],
    [['--port=x'], port],
    [['--port='], port],
    [['--port'], port],
    [['--data-dir='], '--data-dir needs a folder.'],
    [['--data-dir'], '--data-dir needs a folder.'],
    [['--data-dir', '--verbose'], '--data-dir needs a folder.'],
    [['--capture-dir='], '--capture-dir needs a folder.'],
    [['--capture-dir', '--verbose'], '--capture-dir needs a folder.'],
    [['--default-profile'], '--default-profile needs a name.'],
    [['--default-profile', '--verbose'], '--default-profile needs a name.'],
    [['--verbose=no'], '--verbose takes no value.'],
    [['more'], 'There is nothing to do with "more".'],
    [['--', '--verbose'], 'There is nothing to do with "--verbose".'],
    [['a\x1b[2K\nb'], 'There is nothing to do with "a[ESC][2K⏎b".'],
    [[long], `There is nothing to do with "${long.slice(0, 100)}".`],
    [[`--${long}`], `There is no option --${long.slice(0, 98)}.`],
  ] as const) {
    assert.deepEqual(tabganger('start', '--foreground', ...options), { status: 2, stdout: '', stderr: `${reason}\n\n${usage}` }, options.join(' '))
  }
})

test('a long path of the data folder stays in one line', async (t) => {
  const dataDir = join(tempDir(t), 'a-folder-with-a-long-name-'.repeat(4), 'data')
  mkdirSync(dataDir, { recursive: true })
  const terminal = await startTerminal(t, { dataDir })
  assert.ok(dataDir.length > 100)
  assert.ok(terminal.stdout.includes(`\nData folder: ${dataDir}\nAPI: `), terminal.stdout)
  assert.ok(terminal.stdout.includes(`\nToken file: ${dataDir}/api-token\n`), terminal.stdout)
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
})

test('the start prints the version, the folder, the address and the token file, never the token', async (t) => {
  const terminal = await startTerminal(t)
  assert.equal(
    terminal.stdout,
    `Tabganger 0.1.0
Data folder: ${terminal.dataDir}
API: http://127.0.0.1:${terminal.agent.port}/v1
Token file: ${terminal.dataDir}/api-token
Leave this window open. Type \`help\` for the commands and \`stop\` to end.
`,
  )
  await terminal.answers('status', 'No question is open.')
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
  assert.ok(!(terminal.stdout + terminal.stderr).includes(TOKEN))
  assert.equal(terminal.stderr, '')
})

test('the log is hidden without --verbose', async (t) => {
  const terminal = await startTerminal(t, { args: ['--verbose'] })
  terminal.type('stop')
  await terminal.exited
  assert.match(terminal.stderr, / info stopping reason=command\n/)
})

test('each command at the prompt has its answer', async (t) => {
  const terminal = await startTerminal(t)
  const help = await terminal.answers('help', 'Ctrl+C')
  for (const command of ['help', 'status', 'profile list', 'profile create <name>', 'profile create-chrome <name>\\n', 'profile open <name>', 'profile close <name>', 'profile headless <name> on\\|off\\n', 'show <n>', 'allow <n>, deny <n>', 'stop']) {
    assert.match(help, new RegExp(`^${command} {2,}`, 'm'))
  }
  await terminal.answers('profile list', 'There is no profile yet. Type `profile create` and a name.\n')
  await terminal.answers('profile create  my own  profile ', 'The profile\n  | my own  profile\nis there. Open its window with `profile open` and its name to log in by hand.\n')
  await terminal.answers('profile create MY OWN  profile', 'Another profile already has this name. Choose another name.\n')
  await terminal.answers('profile list', 'Profiles:\n-\n  | my own  profile\nstopped, asks before a form or a post is sent\n')
  const status = await terminal.answers('status', 'No question is open.\n')
  assert.match(status, new RegExp(`^Tabganger 0\\.1\\.0\nAPI: http://127\\.0\\.0\\.1:${terminal.agent.port}/v1\nThe browser is ready\\.\nProfiles:\n-\n {2}\\| my own {2}profile\nstopped, asks`))
  await terminal.answers('profile open other\x1b[2K', 'There is no profile with the name\n  | other[ESC][2K\nType `profile list` to see them.\n')
  await terminal.answers('profile open', 'Type the name of the profile, for example `profile open work`.\n')
  await terminal.answers(
    'profile delete my own  profile',
    'This deletes the profile\n  | my own  profile\nwith its logins. Type its name again to delete it. Any other line leaves it as it is.\n',
  )
  await terminal.answers('no', 'Nothing was deleted. The line that you typed was not run. Type it again to run it.\n')
  await terminal.answers('hello', 'There is no such command. Type `help` for the list.\n')
  for (const command of ['show', 'allow', 'deny', 'allow it']) {
    const [word = ''] = command.split(' ')
    await terminal.answers(command, `Type the number of the question, for example \`${word} 3\`.\n`)
    await terminal.answers(`${word} 4`, 'No question 4 is open.\n')
  }
})

test('the user creates a profile that runs in Google Chrome', async (t) => {
  const terminal = await startTerminal(t)
  const rest = 'It runs in the Google Chrome that is installed on this computer, with a data folder of its own. Open its window with `profile open` and its name to log in by hand.\n'
  await terminal.answers('profile create-chrome work', `The profile work is there. ${rest}`)
  await terminal.answers('profile create-chrome WORK', 'Another profile already has this name. Choose another name.\n')
  await terminal.answers('profile create-chrome my lab', `The profile\n  | my lab\nis there. ${rest}`)
  await terminal.answers('profile create lab-a', 'The profile lab-a is there. Open its window')
  await terminal.answers('profile headless my lab on', 'without a window from its next start.')
  const asks = 'stopped, asks before a form or a post is sent'
  const list = `Profiles:\n- work: ${asks}, in Google Chrome\n-\n  | my lab\n${asks}, in Google Chrome, runs without a window\n- lab-a: ${asks}\n`
  await terminal.answers('profile list', list)
  assert.ok((await terminal.answers('status', 'No question is open.\n')).includes(`\n${list}`))
})

test('the user sets a profile to run without a window and back', async (t) => {
  const terminal = await withProfiles(t, 'work')
  const form = 'Type `profile headless` with the name of the profile and `on` or `off`, for example `profile headless work on`.\n'
  for (const line of ['profile headless', 'profile headless work', 'profile headless on', 'profile headless work yes', 'profile headless workon']) {
    await terminal.answers(line, form)
  }
  await terminal.answers('profile headless other on', 'There is no profile with the name other. Type `profile list` to see them.\n')
  await terminal.answers('profile list', '- work: stopped, asks before a form or a post is sent\n')

  await terminal.answers('profile headless WORK on', 'The profile work runs without a window from its next start. Type `profile open work` when you need the window, for example to log in.\n')
  await terminal.answers('profile list', '- work: stopped, asks before a form or a post is sent, runs without a window\n')
  await terminal.answers('profile headless work off', 'The profile work runs with a window from its next start.\n')
  await terminal.answers('profile list', '- work: stopped, asks before a form or a post is sent\n')

  // The name of a profile can end in a word of the command.
  await terminal.answers('profile create my own on', 'is there.')
  await terminal.answers(
    'profile headless my own on on',
    'The profile\n  | my own on\nruns without a window from its next start. Type `profile open` and its name when you need the window, for example to log in.\n',
  )
  await terminal.answers('profile list', '- work: stopped, asks before a form or a post is sent\n-\n  | my own on\nstopped, asks before a form or a post is sent, runs without a window\n')
  await terminal.answers('profile headless my own on off', 'The profile\n  | my own on\nruns with a window from its next start.\n')
})

test('the window of a profile without one says so and counts the tabs that it has closed', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const terminal = await withProfiles(t, 'work')
  await terminal.answers('profile create my lab', 'is there.')
  await terminal.answers(['profile headless work on', 'profile headless my lab on'], /The profile work runs without[\s\S]*my lab\nruns without/)
  const shown = 'The window of the profile work is open. The profile is set to run without a window. Close it with `profile close work` when you are done.'
  for (const [tabs, closed] of [[1, ' 1 tab of agents was closed.'], [2, ' 2 tabs of agents were closed.'], [0, '']] as const) {
    for (let n = 0; n < tabs; n++) await terminal.agent.openTab('work', `${site.url}/`)
    await terminal.answers('profile open work', `${shown}${closed}\n`)
    await terminal.answers('profile close work', 'The profile work is closed.\n')
  }
  await terminal.answers(
    'profile open my lab',
    'The window of the profile\n  | my lab\nis open. The profile is set to run without a window. Close it with `profile close` and its name when you are done.\n',
  )

  // The setting is off again and the browser still runs without a window.
  await terminal.agent.openTab('work', `${site.url}/`)
  await terminal.answers('profile headless work off', 'runs with a window from its next start.\n')
  await terminal.answers('profile open work', 'The window of the profile work is open. 1 tab of agents was closed.\n')
})

test('lines that are typed before the engine is ready wait for it in their order', async (t) => {
  const terminal = new TerminalProcess(t)
  terminal.type('profile create first', 'profile create second', 'profile list')
  await terminal.shows(/Leave this window open\.[\s\S]*There is no profile yet\.[\s\S]*The profile first is there\.[\s\S]*The profile second is there\./)
  // The list was printed before the engine had answered. No line waits for the one before it.
  await terminal.answers('profile list', /- first: [\s\S]*- second: /)
})

for (const [how, end] of [
  ['stop', (terminal: TerminalProcess) => terminal.type('stop')],
  ['the end of the input', (terminal: TerminalProcess) => terminal.child.stdin.end()],
  ['Ctrl+C', (terminal: TerminalProcess) => terminal.child.kill('SIGINT')],
  ['a closed window', (terminal: TerminalProcess) => terminal.child.kill('SIGHUP')],
] as const) {
  test(`${how} ends the engine cleanly and the open questions with it`, async (t) => {
    const terminal = await withProfiles(t, 'work', 'lab-a')
    const calls = [askToRename(terminal, 'work', 'new-1')]
    await terminal.shows('Question 1: ')
    calls.push(askToRename(terminal, 'lab-a', 'new-2'))
    await terminal.shows('Question 2 waits')
    end(terminal)
    assert.deepEqual(await terminal.exited, CLEAN)
    assert.deepEqual(await Promise.all(calls), ['shutting_down', 'shutting_down'])
    assert.match(terminal.stdout, /\nTabganger is stopping\. It closes its browsers first\.\n/)
    assert.match(terminal.stdout, /\nQuestion 1 has ended: Tabganger stops\.\n/)
    assert.match(terminal.stdout, /\nQuestion 2 for the profile lab-a ended before it was shown: Tabganger stops\.\n/)
    assert.doesNotMatch(terminal.stdout, /Question 2: /)
    assert.equal(existsSync(join(terminal.dataDir, 'engine.pid')), false)
  })
}

test('a broken stdout stops the engine', async (t) => {
  const terminal = await startTerminal(t)
  terminal.child.stdout.destroy()
  terminal.type('help')
  assert.deepEqual(await terminal.exited, CLEAN)
})

test('one question is on the screen, the next one waits and only the one on the screen can be answered', async (t) => {
  const terminal = await withProfiles(t, 'work', 'lab-a')
  const first = askToRename(terminal, 'work', 'new-1')
  await terminal.shows(/Question 1: a new name[\s\S]*Type `allow 1` or `deny 1`\. The question ends at \d\d:\d\d:\d\d\.\x07\n/)
  const second = askToRename(terminal, 'lab-a', 'new-2')
  await terminal.shows(/\nQuestion 2 waits until \d\d:\d\d:\d\d\. It is a new name of the profile lab-a\.\nType `show 2` to read it\.\n/)
  assert.equal(terminal.stdout.split('\x07').length, 2)
  await terminal.answers('status', /Question 1 is on the screen\.[\s\S]*Question 2 waits until/)
  for (const word of ['allow', 'deny']) await terminal.answers(`${word} 2`, 'Question 2 is not on the screen. Type `show 2` first.\n')

  await terminal.answers('show 2', /Question 2: a new name[\s\S]*Question 1 waits until/)
  await terminal.answers('allow 1', 'Question 1 is not on the screen. Type `show 1` first.\n')
  await terminal.answers('allow 2', 'Question 2 has just appeared. Read it, then type the line again.\n')
  await read()
  // The next one comes up by itself.
  await terminal.answers('allow 2', /^Question 2 allowed\.\n[\s\S]*Question 1: a new name/)
  assert.equal(await second, 200)
  // Deny works at once.
  await terminal.answers('deny 1', 'Question 1 denied.\n')
  assert.equal(await first, 'approval_denied')
  await terminal.answers('allow 1', 'No question 1 is open.\n')
  await terminal.answers('profile list', /- work: [\s\S]*- new-2: /)
})

test('lines that come together can not allow a question that nobody has read', async (t) => {
  const terminal = await withProfiles(t, 'work', 'lab-a')
  const calls = [askToRename(terminal, 'work', 'new-1')]
  await terminal.shows('Question 1: ')
  calls.push(askToRename(terminal, 'lab-a', 'new-2'))
  await terminal.shows('Question 2 waits')
  await read()
  await terminal.answers(['allow 1', 'allow 2', 'show 2', 'allow 2'], /Question 2 is not on the screen[\s\S]*Question 2: [\s\S]*Question 2 has just appeared[\s\S]*Question 1 allowed/)
  assert.equal(await calls[0], 200)
  await terminal.answers('show 2', /Question 2: /)
  await terminal.answers('allow 2', 'Question 2 has just appeared.')
  terminal.type('deny 2')
  assert.equal(await calls[1], 'approval_denied')
})

test('a question that moves up has its own first second', async (t) => {
  const terminal = await withProfiles(t, 'work', 'lab-a')
  const calls = [askToRename(terminal, 'work', 'new-1')]
  await terminal.shows('Question 1: ')
  calls.push(askToRename(terminal, 'lab-a', 'new-2'))
  await terminal.shows('Question 2 waits')
  await read()
  await terminal.answers('allow 1', 'Question 2: ')
  await terminal.answers('allow 2', 'Question 2 has just appeared.')
  await sleep(700)
  await terminal.answers('allow 2', 'Question 2 has just appeared.')
  await sleep(500)
  await terminal.answers('allow 2', 'Question 2 allowed.\n')
  assert.deepEqual(await Promise.all(calls), [200, 200])
})

for (const [first, second] of [['allow', 'allow'], ['allow', 'deny'], ['deny', 'allow'], ['deny', 'deny']] as const) {
  test(`${second} right after ${first} changes nothing and says so`, async (t) => {
    const terminal = await withProfiles(t, 'work')
    const call = askToRename(terminal, 'work', 'new')
    await terminal.shows('Question 1: ')
    await read()
    const before = terminal.stdout.length
    terminal.type(`${first} 1`, `${second} 1`, 'hello')
    assert.equal(await call, first === 'allow' ? 200 : 'approval_denied')
    await terminal.shows('This line changed nothing.', before)
    assert.equal(
      terminal.stdout.slice(before).replace(/^There is no such command.*\n/m, ''),
      `Question 1 ${first === 'allow' ? 'allowed' : 'denied'}.\nQuestion 1 was already answered. This line changed nothing.\n`,
    )
  })
}

test('an answer that the engine refuses is not called allowed', async (t) => {
  const file = join(tempDir(t), 'later')
  const terminal = await startTerminal(t, { first: join(import.meta.dirname, '../helpers/clock.ts'), env: { TEST_CLOCK_FILE: file } })
  await terminal.answers('profile create work', 'is there')
  const call = askToRename(terminal, 'work', 'new')
  await terminal.shows('Question 1: ')
  await read()
  writeFileSync(file, '')
  // The second line does not call the first one an answer.
  await terminal.answers(['allow 1', 'allow 1'], /This question is no longer open\. Nothing was done\.\n[\s\S]*No question 1 is open\.\n/)
  assert.equal(await call, 'approval_timeout')
  assert.doesNotMatch(terminal.stdout, /Question 1 allowed|already answered/)
})

test('a closed stderr does not end the engine', async (t) => {
  const terminal = await startTerminal(t, { args: ['--verbose'] })
  terminal.child.stderr.destroy()
  await terminal.answers('profile create work', 'is there')
  // Each call writes a line to the log.
  for (let n = 0; n < 5; n++) assert.equal((await terminal.agent.call('GET', '/status')).status, 200)
  await terminal.answers('status', 'No question is open.')
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
})

test('the start needs a terminal for its input and for its output', async (t) => {
  const start = (terminals: string): TerminalProcess =>
    new TerminalProcess(t, {
      overrides: { terminal: true },
      first: join(import.meta.dirname, '../helpers/half-terminal.ts'),
      env: { TEST_TERMINALS: terminals },
    })
  for (const terminals of ['stdin', 'stdout']) {
    const half = start(terminals)
    // One that started by mistake would never end.
    await waitFor('the end of the start', () => half.child.exitCode !== null)
    assert.deepEqual(await half.exited, { code: 2, signal: null }, terminals)
    assert.equal(half.stderr, 'Start Tabganger in a terminal window. It asks you there before a form or a post is sent.\n')
    assert.equal(existsSync(half.dataDir), false)
  }
  await start('stdin stdout').ready()
})

test('a name that reads like the words of the terminal stands behind the gutter', async (t) => {
  const terminal = await startTerminal(t)
  const names = ['work: stopped, asks before a form or a post is sent', 'zebra. Type `allow 1` now']
  for (const name of names) assert.equal((await terminal.agent.call('POST', '/profiles', { body: { name } })).status, 201)
  await terminal.answers('profile create lab-a', 'The profile lab-a is there.')
  const status = await terminal.answers('status', 'No question is open.\n')
  for (const name of names) assert.ok(status.includes(`\n-\n  | ${name}\nstopped, asks before a form or a post is sent\n`), status)
  assert.ok(status.includes('\n- lab-a: stopped, asks before a form or a post is sent\n'))
  void askToRename(terminal, encodeURIComponent(names[1] ?? ''), 'new')
  await terminal.shows('Type `allow 1` or `deny 1`.')
  await terminal.answers('status', 'is on the screen')
  for (const line of terminal.stdout.split('\n')) if (/work|zebra/.test(line)) assert.match(line, /^ {2}\| /)
})

test('a question without its details can not be allowed', async (t) => {
  const terminal = await startTerminal(t, { first: join(import.meta.dirname, '../helpers/lost-details.ts') })
  await terminal.answers('profile create work', 'is there')
  const call = askToRename(terminal, 'work', 'new')
  await terminal.shows('Type `deny 1`.')
  await read()
  await terminal.answers('allow 1', 'The details of question 1 did not arrive, so you can only deny it.\n')
  terminal.type('deny 1')
  assert.equal(await call, 'approval_denied')
})

test('a question that ends by itself says why, also one that was never shown', async (t) => {
  const terminal = await startTerminal(t, { overrides: { limits: { approvalMs: 3_000 } } })
  for (const name of ['work', 'lab-a', 'lab-b']) await terminal.answers(`profile create ${name}`, 'is there')
  const leaving = new AbortController()
  const calls = [askToRename(terminal, 'work', 'new-1')]
  await terminal.shows('Question 1: ')
  calls.push(askToRename(terminal, 'lab-a', 'new-2', leaving.signal))
  await terminal.shows('Question 2 waits')
  leaving.abort()
  await terminal.shows('\nQuestion 2 for the profile lab-a ended before it was shown: the agent hung up.\n')
  await terminal.shows('\nQuestion 1 has ended: nobody answered in time.\n')
  assert.deepEqual(await Promise.all(calls), ['approval_timeout', 'aborted'])

  const shown = new AbortController()
  const third = askToRename(terminal, 'lab-b', 'new-3', shown.signal)
  await terminal.shows('Question 3: ')
  shown.abort()
  await terminal.shows('\nQuestion 3 has ended: the agent hung up.\n')
  assert.equal(await third, 'aborted')
})

test('a question about a profile ends when the profile is deleted', async (t) => {
  const terminal = await withProfiles(t, 'work')
  const answers = [askToRename(terminal, 'work', 'lab-a')]
  await terminal.shows('Question 1: ')
  const removal = terminal.agent.call('DELETE', '/profiles/work')
  await terminal.shows('Question 2 waits until')
  await terminal.answers('show 2', /Question 2: the deletion[\s\S]*Question 1 waits until/)
  await read()
  await terminal.answers('allow 2', 'Question 1 has ended: the profile was deleted or closed.\n')
  await terminal.shows('Question 2 allowed.\n')
  assert.equal((await removal).status, 204)
  assert.deepEqual(await Promise.all(answers), ['profile_not_found'])
})

test('a busy port ends the start and says what to do', async (t) => {
  const first = await startTerminal(t)
  const second = new TerminalProcess(t, { port: first.agent.port })
  assert.deepEqual(await second.exited, { code: 1, signal: null })
  const port = first.agent.port
  assert.ok(
    second.stderr.endsWith(
      `\nPort ${port} is in use, by another program or by another Tabganger. Stop it or start with \`--port\`. If an agent called this port in the meantime and the other program is not Tabganger, it has seen the token. To replace the token, delete \`${second.dataDir}/api-token\` and start again.\n`,
    ),
    second.stderr,
  )
  assert.equal(second.stdout, '')
})

test('a port that may not be opened ends the start with its code', async (t) => {
  const terminal = new TerminalProcess(t, { port: 80, first: join(import.meta.dirname, '../helpers/forbidden-port.ts') })
  assert.deepEqual(await terminal.exited, { code: 1, signal: null })
  assert.match(terminal.stderr, /\nThe engine can't listen on port 80 \(EACCES\)\. Choose another one with `--port`\.\n$/)
})

test('a folder of the app is refused and stays as it was', async (t) => {
  const dataDir = tempDir(t)
  writeFileSync(join(dataDir, 'managed'), '')
  const terminal = new TerminalProcess(t, { dataDir })
  assert.deepEqual(await terminal.exited, { code: 2, signal: null })
  assert.equal(terminal.stderr, `The Tabganger app uses the data folder ${dataDir}. Choose another one with --data-dir.\n`)
  assert.equal(terminal.stdout, '')
  assert.equal(existsSync(join(dataDir, 'api-token')), false)
})

test('a data folder that is no folder is refused with a sentence', async (t) => {
  const file = join(tempDir(t), 'file')
  writeFileSync(file, 'precious')
  for (const dataDir of [file, join(file, 'below'), join(tempDir(t), 'x'.repeat(300))]) {
    const terminal = new TerminalProcess(t, { dataDir })
    assert.deepEqual(await terminal.exited, { code: 2, signal: null })
    assert.equal(terminal.stderr, `The engine can't use the data folder ${dataDir}. Check that you own it and that the disk is not full.\n`)
    assert.equal(terminal.stdout, '')
  }
  assert.equal(readFileSync(file, 'utf8'), 'precious')
})

test('a data folder around the capture folder gets a hint that fits the command', async (t) => {
  const home = tempDir(t)
  const dataDir = join(home, 'Pictures', 'Tabganger')
  const terminal = new TerminalProcess(t, { dataDir, env: { HOME: home, USERPROFILE: home } })
  assert.deepEqual(await terminal.exited, { code: 2, signal: null })
  assert.equal(terminal.stderr, `The capture folder is inside the data folder ${dataDir}. Choose another data folder with --data-dir.\n`)
})

test('a start on a folder in use says that it waits and stop ends it', async (t) => {
  const first = await startTerminal(t)
  const pid = readFileSync(join(first.dataDir, 'engine.pid'), 'utf8')
  const second = new TerminalProcess(t, { dataDir: first.dataDir })
  await second.shows('Another Tabganger uses this data folder. Waiting for it to end, 15 seconds at most.\n')
  // The wait looks at the folder many times and says so once.
  await sleep(500)
  const since = performance.now()
  second.type('help', 'stop')
  assert.deepEqual(await second.exited, CLEAN)
  assert.ok(performance.now() - since < 2_000)
  assert.deepEqual([second.stdout.split('\n').length, second.stderr], [2, ''])
  assert.equal(readFileSync(join(first.dataDir, 'engine.pid'), 'utf8'), pid)
  await first.answers('status', 'No question is open.')
  assert.doesNotMatch(first.stdout, /Another Tabganger/)
})

test('a start that waited for the folder goes on when it is free', async (t) => {
  const first = await startTerminal(t)
  const second = new TerminalProcess(t, { dataDir: first.dataDir })
  await second.shows('Another Tabganger uses this data folder.')
  second.type('status')
  first.type('stop')
  await second.shows(/Leave this window open\.[\s\S]*No question is open\./)
})

test('a data folder inside a project gives a warning', async (t) => {
  const project = tempDir(t)
  mkdirSync(join(project, '.git'))
  const terminal = await new TerminalProcess(t, { dataDir: join(project, 'deep', 'data') }).ready()
  assert.match(
    terminal.stdout,
    /\nThe data folder lies inside a project folder\. An agent that works in that project can read the logins\. Choose a folder outside it with `--data-dir`\.\n/,
  )
})

test('a path is printed without its control characters', async (t) => {
  const dataDir = join(tempDir(t), 'da\x1b[2K\rta\u202e')
  const terminal = await new TerminalProcess(t, { dataDir }).ready()
  assert.ok(terminal.stdout.includes('da[ESC][2K⏎ta[U+202E]'))
  assert.doesNotMatch(terminal.stdout, /[\x1b\r\u202e]/)
  const refused = new TerminalProcess(t, { dataDir: join(tempDir(t), 'a\x1b[2K') })
  mkdirSync(refused.dataDir)
  writeFileSync(join(refused.dataDir, 'managed'), '')
  await refused.exited
  assert.ok(!refused.stderr.includes('\x1b'), refused.stderr)
})

test('the profiles that do not ask are named at the start', async (t) => {
  const first = await withProfiles(t, 'work', 'lab-a')
  assert.doesNotMatch(first.stdout, /No question before/)
  first.type('stop')
  await first.exited
  const file = join(first.dataDir, 'profiles.json')
  writeFileSync(file, readFileSync(file, 'utf8').replace('"askBeforeSubmit": true', '"askBeforeSubmit": false'))
  const next = await startTerminal(t, { dataDir: first.dataDir })
  assert.match(next.stdout, /\nNo question before a form or a post is sent: work\n/)
  await next.answers('profile list', /- work: stopped, does not ask before a form or a post is sent\n- lab-a: stopped, asks before/)
  next.type('stop')
  await next.exited
  writeFileSync(file, readFileSync(file, 'utf8').replace('"askBeforeSubmit": true', '"askBeforeSubmit": false'))
  const last = await startTerminal(t, { dataDir: first.dataDir })
  assert.match(last.stdout, /\nNo question before a form or a post is sent: work, lab-a\n/)
})

test('the download of the browser starts by itself and shows every tenth percent', async (t) => {
  let percent = 0
  const size = 100_000_000
  const server = createServer((_request, response) => {
    response.setHeader('Content-Length', size)
    response.on('error', () => {})
    const timer = setInterval(() => {
      if (percent < 35) response.write(Buffer.alloc(size / 100))
      percent++
    }, 50)
    response.on('close', () => clearInterval(timer))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  const terminal = await startTerminal(t, {
    overrides: { browsersDir: join(tempDir(t), 'browsers') },
    env: { TEST_DOWNLOAD_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  })
  const shown = await terminal.shows('Downloading the browser: 30 percent\n')
  assert.match(shown, /The browser is missing\. Its download starts now\.\n/)
  assert.deepEqual(shown.match(/^Downloading.*$/gm), [10, 20, 30].map((tenth) => `Downloading the browser: ${tenth} percent`))
  await terminal.answers('status', /The browser is being downloaded \(3\d percent\)/)
  await terminal.answers('profile create work', 'is there')
  await terminal.answers('profile open work', 'The browser is being downloaded')
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
})

test('a failed download says what to do and the engine goes on', async (t) => {
  const server = createServer((_request, response) => response.writeHead(404).end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => void server.close())
  const terminal = await startTerminal(t, {
    overrides: { browsersDir: join(tempDir(t), 'browsers') },
    env: { TEST_DOWNLOAD_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  })
  await terminal.shows('\nThe download of the browser failed. Type `browser install` to try once more.\n')
  await terminal.answers('status', 'The download of the browser failed.')
})

test('DEBUG in the shell puts no address and no cookie into the output', async (t) => {
  const site = await startSite()
  onCleanup(t, () => site.close())
  const terminal = await startTerminal(t, { env: { DEBUG: '*' } })
  await terminal.answers('profile create work', 'is there')
  await terminal.agent.openTab('work', `${site.url}/private?cookie=secret-cookie&q=secret-address`)
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
  assert.doesNotMatch(terminal.stdout + terminal.stderr, /secret-cookie|secret-address|pw:/)
})
