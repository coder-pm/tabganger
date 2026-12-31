// The lines at the prompt that change a profile or a setting.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { onCleanup, tempDir } from '../helpers/cleanup.ts'
import { TOKEN } from '../helpers/environment.ts'
import { startMcp } from '../helpers/mcp-client.ts'
import { pickPort } from '../helpers/ports.ts'
import { startTerminal, TerminalProcess } from '../helpers/terminal-process.ts'
import { waitFor } from '../helpers/wait.ts'

const CLEAN = { code: 0, signal: null }
const REFUSED = { code: 1, signal: null }
const KILLED = { code: null, signal: 'SIGKILL' }
const RENAME = 'Type `profile rename` with the name, the word `to` and the new name, for example `profile rename work to lab`.\n'
const NOT_RUN = 'The line that you typed was not run. Type it again to run it.\n'
const TOO_FAST = 'The text above has only just appeared. Read it, then type the line again.\n'
const TOKEN_LINE = /^[\w-]{43}$/m

/** Longer than a text has to be on the screen before a line can confirm it. */
const read = (): Promise<void> => sleep(1_100)

/** A terminal with these profiles. At the end every line of its own words is held against the writing rules. */
async function setUp(t: TestContext, names: string[] = ['work'], options: Parameters<typeof startTerminal>[1] = {}): Promise<TerminalProcess> {
  const terminal = await startTerminal(t, options)
  onCleanup(t, () => {
    for (const line of terminal.stdout.split('\n')) if (!line.startsWith('  | ')) assert.doesNotMatch(line, /[\u2014;!?]|, and/, 'the writing rules')
  })
  for (const name of names) await terminal.answers(`profile create ${name}`, 'log in by hand.\n')
  return terminal
}

interface Listed {
  id: string
  name: string
}

async function profiles({ agent }: TerminalProcess): Promise<Listed[]> {
  return ((await agent.call('GET', '/profiles')).body as { profiles: Listed[] }).profiles
}

const names = async (terminal: TerminalProcess): Promise<string[]> => (await profiles(terminal)).map(({ name }) => name)

async function idOf(terminal: TerminalProcess, name: string): Promise<string> {
  const id = (await profiles(terminal)).find((profile) => profile.name === name)?.id
  assert.ok(id)
  return id
}

/** A file that puts the engine into this folder before it starts. */
function startIn(t: TestContext, folder: string): string {
  const file = join(tempDir(t), 'start-in.mjs')
  writeFileSync(file, `process.chdir(${JSON.stringify(folder)})\n`)
  return file
}

/**
 * A file that holds up each look at the folder while the folder is missing, or only once it is there. The prompt
 * looks at a missing folder twice and then makes it, so the look at one that is there is the one of the engine.
 * Without a time the look never ends. With `pipe` it does not end either and keeps a file thread of Node, as a
 * folder on a disk that does not answer does. `looks` tells how many looks were held up.
 */
function holdUp(
  t: TestContext,
  folder: string | string[],
  when: 'missing' | 'there',
  how?: number | 'pipe',
): { first: string; held: () => Promise<unknown>; looks: () => number } {
  const [file, mark, pipe] = [join(tempDir(t), 'hold-up.mjs'), join(tempDir(t), 'held'), join(tempDir(t), 'pipe')]
  if (how === 'pipe') execFileSync('mkfifo', [pipe])
  const wait =
    how === 'pipe'
      ? // Nobody writes to it, so the call never comes back.
        `promises.open(${JSON.stringify(pipe)}, 'r')`
      : `new Promise((resolve) => ${how === undefined ? '{}' : `setTimeout(resolve, ${how})`})`
  writeFileSync(
    file,
    `import { appendFileSync, existsSync, promises } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { realpath } = promises
promises.realpath = async (path, ...rest) => {
  if (${JSON.stringify([folder].flat())}.includes(path) && existsSync(path) === ${when === 'there'}) {
    appendFileSync(${JSON.stringify(mark)}, '.')
    await ${wait}
  }
  return realpath(path, ...rest)
}
syncBuiltinESMExports()
`,
  )
  const looks = (): number => (existsSync(mark) ? readFileSync(mark, 'utf8').length : 0)
  return { first: file, held: () => waitFor('the look at the folder', () => looks() > 0), looks }
}

/** How the process ended, or a word when it still runs after 7 seconds. The whole shutdown ends with a kill after 8. */
const endOf = ({ exited }: TerminalProcess): Promise<unknown> => Promise.race([exited, sleep(7_000, 'still running', { ref: false })])

const NO_PIPE = process.platform === 'win32' && 'Windows has no named pipe in a folder'
const CHECKS_FULL = 'Two folders are still being checked. This line waits for one of them. If neither answers, stop Tabganger and start it again.\n'
const INSIDE = 'This folder lies inside the data folder, which holds your logins. Type `captures` with another one.\n'
const STOPPING = 'Tabganger is stopping. It closes its browsers first.\n'

const replacedLine = (folder: string): string => `A later \`captures\` line has replaced this one: ${folder}\n`

/** Lets an agent ask to rename the profile. Returns what comes of it. */
function askToRename(terminal: TerminalProcess, from: string, to: string, signal?: AbortSignal): Promise<number | string> {
  return terminal.agent.call('PATCH', `/profiles/${from}`, { body: { name: to }, ...(signal ? { signal } : {}) }).then(
    ({ status, body }) => (status === 200 ? 200 : (body as { error: { code: string } }).error.code),
    () => 'aborted',
  )
}

/** Types the line and waits for the terminal's own question. */
async function startDelete(terminal: TerminalProcess, name = 'work'): Promise<void> {
  await terminal.answers(`profile delete ${name}`, 'Any other line leaves it as it is.\n')
}

async function startToken(terminal: TerminalProcess): Promise<void> {
  await terminal.answers('token new', 'Type `token new` again to do it. Any other line leaves the token as it is.\n')
}

const status = async (terminal: TerminalProcess, token = TOKEN): Promise<number> => (await terminal.agent.call('GET', '/status', { token })).status
const tokenIn = ({ dataDir }: TerminalProcess): string => readFileSync(join(dataDir, 'api-token'), 'utf8').trim()

test('the help names every line within 80 columns', async (t) => {
  const terminal = await setUp(t, [])
  const help = await terminal.answers('help', 'Ctrl+C\n')
  for (const line of [
    'profile create-chrome <name>',
    'profile ask <name> on|off',
    'profile rename <name> to <new name>',
    'profile delete <name>',
    'default <name>',
    'default none',
    'captures <folder>',
    'captures default',
    'port <number>',
    'token show',
    'token new',
    'log',
    'browser install',
  ]) {
    assert.ok(help.split('\n').some((shown) => shown === line || shown.startsWith(`${line}  `)), line)
  }
  assert.match(help, /typed \.\/default/)
  for (const line of help.split('\n')) assert.ok(line.length <= 80, line)
})

test('each new line in a wrong form says what to type', async (t) => {
  const terminal = await setUp(t)
  const port = 'Type `port` with a whole number from 1 to 65535, for example `port 7718`.\n'
  const ask = 'Type `profile ask` with the name of the profile and `on` or `off`, for example `profile ask work on`.\n'
  const none = 'There is no profile with the name other. Type `profile list` to see them.\n'
  for (const [line, answer] of [
    ['profile', 'Type `profile list` or `profile create`, `profile create-chrome`, `profile open`, `profile close`, `profile headless`, `profile ask`, `profile rename` or `profile delete` with a name.\n'],
    ['profile create-chrome', 'Type the name of the profile, for example `profile create-chrome work`.\n'],
    ['profile rename', RENAME],
    ['profile rename other', RENAME],
    ['profile rename other to', RENAME],
    ['profile rename work to', RENAME],
    ['profile rename work', `The new name is missing. ${RENAME}`],
    ['profile rename other to lab', none],
    ['profile rename a to b to c', 'No profile has the name that stands before a `to` in this line. Type `profile list` to see them.\n'],
    ['profile delete', 'Type the name of the profile, for example `profile delete work`.\n'],
    ['profile delete other', none],
    ['profile ask', ask],
    ['profile ask work', ask],
    ['profile ask work maybe', ask],
    ['profile ask other off', none],
    ['default', 'Type `default` with the name of a profile, for example `default work`, or type `default none`.\n'],
    ['default other', none],
    ['captures', 'Type `captures` with a folder, for example `captures ~/Pictures/work`, or type `captures default`.\n'],
    ['port', port],
    ['port x', port],
    ['port 0', port],
    ['port 70000', port],
    ['port -1', port],
    ['port 1e3', port],
    ['port 80 80', port],
    ['token', 'Type `token show` or `token new`.\n'],
    ['token old', 'Type `token show` or `token new`.\n'],
    ['browser', 'Type `browser install` to try the download of the browser again.\n'],
  ] as const) {
    const before = terminal.stdout.length
    await terminal.answers(line, answer)
    assert.equal(terminal.stdout.slice(before), answer, line)
  }
  assert.deepEqual(await names(terminal), ['work'])
  assert.equal(await status(terminal), 200)
})

test('the user renames a profile', async (t) => {
  const terminal = await setUp(t, ['work', 'lab-a'])
  await terminal.answers('profile rename WORK to new', 'The profile work is now called new. Agents have to use the new name from now on.\n')
  await terminal.answers('profile rename new to LAB-A', 'Another profile already has this name. Choose another name.\n')
  await terminal.answers('profile rename new to my own  name', 'The profile\n  | new\nis now called\n  | my own  name\nAgents have to use the new name from now on.\n')
  await terminal.answers('profile rename my own  name to back', 'from now on.\n')
  await terminal.answers(`profile rename ${await idOf(terminal, 'back')} to last`, 'The profile back is now called last.')
  assert.deepEqual(await names(terminal), ['last', 'lab-a'])
})

test('a name with the word to in it is told apart from the new name', async (t) => {
  const terminal = await setUp(t, ['trip', 'trip to rome', 'way to go'])
  await terminal.answers('profile rename trip to rome', `The new name is missing. ${RENAME}`)
  assert.deepEqual(await names(terminal), ['trip', 'trip to rome', 'way to go'])

  await terminal.answers('profile rename way to go to way to stay', 'from now on.\n')
  assert.deepEqual(await names(terminal), ['trip', 'trip to rome', 'way to stay'])

  const [short, long] = [await idOf(terminal, 'trip'), await idOf(terminal, 'trip to rome')]
  await terminal.answers(
    'profile rename trip to rome to paris',
    `More than one profile fits this line, so nothing was renamed:\n- trip: ${short}\n-\n  | trip to rome\n${long}\nType the id in place of the name, for example \`profile rename ${short} to\` and the new name.\n`,
  )
  assert.deepEqual(await names(terminal), ['trip', 'trip to rome', 'way to stay'])
  await terminal.answers(`profile rename ${long} to paris`, 'from now on.\n')
  assert.deepEqual(await names(terminal), ['trip', 'paris', 'way to stay'])
})

test('a profile is deleted with its folder when its name is typed again', async (t) => {
  const terminal = await setUp(t, ['work', 'lab-a'])
  const folder = join(terminal.dataDir, 'profiles', await idOf(terminal, 'work'))
  mkdirSync(folder)
  await terminal.answers('profile delete Work', 'This deletes the profile work with its logins. Type its name again to delete it. Any other line leaves it as it is.\n')
  await read()
  // An empty line is no answer.
  terminal.type('', '  ')
  await terminal.answers('work', 'The profile work is deleted.\n')
  assert.deepEqual(await names(terminal), ['lab-a'])
  assert.equal(existsSync(folder), false)
})

test('the name confirms a delete in any case of its letters', async (t) => {
  const terminal = await setUp(t)
  await startDelete(terminal)
  await read()
  await terminal.answers('WORK', 'The profile work is deleted.\n')
  assert.deepEqual(await names(terminal), [])
})

test('the id confirms a delete that named the id and no other', async (t) => {
  const terminal = await setUp(t)
  // The first character of the name shows as a blank and has no key.
  const name = '\u3164 lab-a'
  assert.equal((await terminal.agent.call('POST', '/profiles', { body: { name } })).status, 201)
  const id = await idOf(terminal, name)
  const text = await terminal.answers(`profile delete ${id}`, 'Any other line leaves it as it is.\n')
  assert.match(text, /with its logins\. Type its id again to delete it\. /)
  await read()
  await terminal.answers(id, 'is deleted.\n')
  assert.deepEqual(await names(terminal), ['work'])

  await startDelete(terminal)
  await read()
  await terminal.answers(await idOf(terminal, 'work'), `Nothing was deleted. ${NOT_RUN}`)
  assert.deepEqual(await names(terminal), ['work'])

  // The name confirms it in both cases.
  await startDelete(terminal, await idOf(terminal, 'work'))
  await read()
  await terminal.answers('work', 'The profile work is deleted.\n')
  assert.deepEqual(await names(terminal), [])
})

test('a line that comes together with the question deletes nothing and the question stays', async (t) => {
  const terminal = await setUp(t)
  await terminal.answers(['profile delete work', 'work'], `Any other line leaves it as it is.\n${TOO_FAST}`)
  assert.deepEqual(await names(terminal), ['work'])
  await read()
  await terminal.answers('work', 'The profile work is deleted.\n')
  assert.deepEqual(await names(terminal), [])
})

test('lines that are typed before the engine is ready confirm nothing', async (t) => {
  const first = await setUp(t)
  first.type('stop')
  await first.exited
  const terminal = new TerminalProcess(t, { dataDir: first.dataDir })
  terminal.type('profile delete work', 'work')
  await terminal.shows(TOO_FAST)
  assert.deepEqual(await names(terminal), ['work'])
  await read()
  await terminal.answers('work', 'The profile work is deleted.\n')
})

test('any other line ends the question and is not run', async (t) => {
  const terminal = await setUp(t)
  for (const line of ['profile create lab-a', 'yes', 'profile delete work']) {
    await startDelete(terminal)
    await read()
    await terminal.answers(line, `Nothing was deleted. ${NOT_RUN}`)
    assert.deepEqual(await names(terminal), ['work'])
  }
  // The question is over, so the name alone is no line.
  await terminal.answers('work', 'There is no such command.')
  await terminal.answers('profile create lab-a', 'The profile lab-a is there.')
})

test('stop is not held up by a question of the terminal', async (t) => {
  const terminal = await setUp(t)
  await startDelete(terminal)
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
  assert.ok(terminal.stdout.endsWith('\nNothing was deleted.\nTabganger is stopping. It closes its browsers first.\n'), terminal.stdout)
  assert.match(readFileSync(join(terminal.dataDir, 'profiles.json'), 'utf8'), /"name": "work"/)
})

test('a stop from outside ends the question of the terminal first', async (t) => {
  for (const [what, stop] of [
    ['the end of the input', ({ child }: TerminalProcess) => void child.stdin.end()],
    ['Ctrl+C', ({ child }: TerminalProcess) => void child.kill('SIGINT')],
  ] as const) {
    const terminal = await setUp(t)
    await startDelete(terminal)
    stop(terminal)
    assert.deepEqual(await terminal.exited, CLEAN, what)
    assert.ok(terminal.stdout.endsWith('\nNothing was deleted.\nTabganger is stopping. It closes its browsers first.\n'), `${what}: ${terminal.stdout}`)
  }
})

test('an answer to an agent is not held up by a question of the terminal', async (t) => {
  const terminal = await setUp(t, ['work', 'lab-a'])
  for (const [n, [word, result]] of ([['deny', 'approval_denied'], ['allow', 200]] as const).entries()) {
    const call = askToRename(terminal, 'lab-a', 'lab-b')
    await terminal.shows(`Type \`allow ${n + 1}\``)
    await read()
    await startDelete(terminal)
    await terminal.answers(`${word} ${n + 1}`, /^Nothing was deleted\.\nQuestion \d (allowed|denied)\.\n/)
    assert.equal(await call, result)
  }
  assert.deepEqual(await names(terminal), ['work', 'lab-b'])
})

test('a question that nobody confirms ends by itself', async (t) => {
  const terminal = await setUp(t, ['work'], { overrides: { confirmMs: 1_500 } })
  await startDelete(terminal)
  await terminal.shows('\nNo answer came in time. Nothing was deleted.\n')
  await terminal.answers('work', 'There is no such command.')
  assert.deepEqual(await names(terminal), ['work'])
})

test('each question of the terminal has its whole time', async (t) => {
  const terminal = await setUp(t, ['work'], { overrides: { confirmMs: 4_000 } })
  await startDelete(terminal)
  await sleep(2_500)
  await terminal.answers('no', `Nothing was deleted. ${NOT_RUN}`)
  await startDelete(terminal)
  // By now the time of the first question is over.
  await sleep(2_500)
  await terminal.answers('work', 'The profile work is deleted.\n')
})

test('a profile with the name of a command is deleted by that name', async (t) => {
  const terminal = await setUp(t, ['stop', 'allow 1'])
  await startDelete(terminal, 'stop')
  await read()
  await terminal.answers('stop', 'The profile stop is deleted.\n')
  await startDelete(terminal, 'allow 1')
  await read()
  await terminal.answers('allow 1', 'The profile\n  | allow 1\nis deleted.\n')
  assert.deepEqual(await names(terminal), [])
})

test('a profile that got another name in the meantime is not deleted', async (t) => {
  const terminal = await setUp(t)
  // Both lines run before the engine has taken the first one.
  const asks = 'Any other line leaves it as it is.\n'
  const question = await terminal.answers(['profile rename work to lab', 'profile delete work'], asks)
  assert.ok(question.endsWith(asks), question)
  const ended = await terminal.answers('profile list', 'is now called lab')
  assert.ok(ended.startsWith(`Nothing was deleted. ${NOT_RUN}The profile work is now called lab.`), ended)
  assert.deepEqual(await names(terminal), ['lab'])
  await terminal.answers(['profile rename lab to work', 'profile delete lab'], asks)
  await waitFor('the new name', async () => (await names(terminal))[0] === 'work')
  await read()
  // The reply that waited comes first.
  const refused = await terminal.answers('lab', 'The profile has another name now or is gone. Nothing was deleted.\n')
  assert.match(refused, /^The profile lab is now called work\. .*\nThe profile has another name now/)
  assert.deepEqual(await names(terminal), ['work'])
})

test('a question of an agent is printed when the one of the terminal is over', async (t) => {
  const terminal = await setUp(t, ['work', 'lab-a', 'lab-b', 'lab-c'])
  await startDelete(terminal)
  const before = terminal.stdout.length
  const leaving = new AbortController()
  const gone = askToRename(terminal, 'lab-c', 'new-0', leaving.signal)
  await asked(terminal, 1)
  const calls = [askToRename(terminal, 'lab-a', 'new-1')]
  await asked(terminal, 2)
  calls.push(askToRename(terminal, 'lab-b', 'new-2'))
  await asked(terminal, 3)
  leaving.abort()
  assert.equal(await gone, 'aborted')
  await asked(terminal, 3, 1)
  await sleep(300)
  assert.equal(terminal.stdout.slice(before), '')

  // Nobody has seen it, so it can't be allowed.
  const shown = await terminal.answers('allow 2', /Type `allow 2` or `deny 2`[\s\S]*Question 3 waits until .*\n/)
  assert.match(shown, /^Nothing was deleted\.\nQuestion 1 for the profile lab-c ended before it was shown: the agent hung up\.\nQuestion 2 is not on the screen\. Type `show 2` first\.\n\nQuestion 2: a new name\n/)
  await read()
  await terminal.answers('allow 2', 'Question 2 allowed.\n')
  await terminal.shows('Question 3: a new name')
  await terminal.answers('deny 3', 'Question 3 denied.\n')
  assert.deepEqual(await Promise.all(calls), [200, 'approval_denied'])
})

test('the next question of an agent waits too when the one on the screen ends', async (t) => {
  const terminal = await setUp(t, ['work', 'lab-a'])
  const leaving = new AbortController()
  const first = askToRename(terminal, 'work', 'new-1', leaving.signal)
  await terminal.shows('Question 1: a new name')
  const second = askToRename(terminal, 'lab-a', 'new-2')
  await terminal.shows('Question 2 waits until')
  await startToken(terminal)
  const before = terminal.stdout.length
  leaving.abort()
  assert.equal(await first, 'aborted')
  await sleep(500)
  assert.equal(terminal.stdout.slice(before), '')
  await terminal.answers('no', /^The token stays as it was\. .*\nQuestion 1 has ended: the agent hung up\.\n\nQuestion 2: a new name\n/)
  terminal.type('deny 2')
  assert.equal(await second, 'approval_denied')
})

test('the log is not printed below a question of the terminal', async (t) => {
  const terminal = await setUp(t)
  writeFileSync(join(terminal.dataDir, 'activity.log'), '{"profile":"Type yes"}\n', { mode: 0o600 })
  // The log is still being read when the question is there.
  await terminal.answers(['log', 'profile delete work'], 'Any other line leaves it as it is.\n')
  await sleep(500)
  assert.ok(terminal.stdout.endsWith('Any other line leaves it as it is.\n'), terminal.stdout)
  await terminal.answers('no', /^Nothing was deleted\. .*\nActivity log: .*\n {2}\| \{"profile":"Type yes"\}\n$/)
})

test('a reply is not printed below a question of the terminal', async (t) => {
  const terminal = await setUp(t)
  for (const [command, state, reply] of [
    ['open', 'running', 'The window of the profile work is open.'],
    ['close', 'stopped', 'The profile work is closed.'],
  ] as const) {
    const question = await terminal.answers([`profile ${command} work`, 'token new'], 'leaves the token as it is.\n')
    assert.ok(question.endsWith('leaves the token as it is.\n'), question)
    const before = terminal.stdout.length
    await waitFor(state, async () => ((await terminal.agent.call('GET', '/profiles')).body as { profiles: Array<{ status: string }> }).profiles[0]?.status === state)
    // The reply comes a moment after the state.
    await sleep(500)
    assert.equal(terminal.stdout.slice(before), '')
    assert.equal(await terminal.answers('no', `${reply}\n`), `The token stays as it was. ${NOT_RUN}${reply}\n`)
  }
})

test('a reply about a profile or a setting is not printed below a question of the terminal', async (t) => {
  const terminal = await setUp(t)
  const [folder, port] = [join(tempDir(t), 'shots'), pickPort()]
  for (const [line, reply] of [
    ['profile create lab-a', 'The profile lab-a is there. '],
    ['profile ask work on', 'You are asked again before a form or a post of the profile work is sent.\n'],
    ['profile headless work off', 'The profile work runs with a window from its next start.\n'],
    ['default work', 'The default profile is now work. '],
    [`captures ${folder}`, `Screenshot folder: ${folder}\n`],
    [`port ${port}`, `The API is now at http://127.0.0.1:${port}/v1.\n`],
  ] as const) {
    const before = terminal.stdout.length
    await terminal.answers([line, 'token new'], 'leaves the token as it is.\n')
    // The reply comes while the question waits.
    await sleep(500)
    const shown = terminal.stdout.slice(before)
    assert.ok(shown.startsWith('This makes a new token.') && shown.endsWith('leaves the token as it is.\n'), `${line}: ${shown}`)
    const after = await terminal.answers('no', reply)
    assert.ok(after.startsWith(`The token stays as it was. ${NOT_RUN}${reply}`), `${line}: ${after}`)
  }
})

test('the text about the setting of a profile says what the setting is, also when a later line was answered first', async (t) => {
  const terminal = await setUp(t, ['work'], { first: join(import.meta.dirname, '../helpers/crossed-answers.ts') })
  const changed = 'The setting of the profile work was changed again while this command ran. '
  const off =
    'Forms and posts of the profile work now go out without a question. An upload of a file still asks. This stays after a restart until you type `profile ask work on`. It counts from the next call. A question that is open now still waits for an answer.\n'
  const on = 'You are asked again before a form or a post of the profile work is sent.\n'
  for (const [lines, text] of [
    [['profile ask work on', 'profile ask work off'], off],
    [['profile ask work off', 'profile ask work on'], on],
  ] as const) {
    assert.equal(await terminal.answers([...lines], /(?:[^\n]+\n){2}/), `${text}${changed}${text}`)
  }
})

test('the text about the setting of a profile has the name that the profile has by then', async (t) => {
  const terminal = await setUp(t, ['work'], { first: join(import.meta.dirname, '../helpers/crossed-answers.ts') })
  const off = /^Forms and posts of the profile lab now go out .* until you type `profile ask lab on`\. .*$/
  const on = /^You are asked again before a form or a post of the profile lab is sent\.$/
  for (const [value, text] of [['off', off], ['on', on]] as const) {
    // The first change is answered after the second one.
    await terminal.answers([`profile ask work ${value}`, 'profile rename work to lab'], 'is now called lab')
    const shown = await terminal.answers(`profile ask lab ${value}`, /(?:[^\n]+\n){2}/)
    const lines = shown.trimEnd().split('\n')
    assert.equal(lines.length, 2, shown)
    for (const line of lines) assert.match(line, text)
    await terminal.answers('profile rename lab to work', 'is now called work')
  }
})

/** Waits until the engine has this many questions behind it, of which some have ended. The log tells. */
async function asked({ dataDir }: TerminalProcess, count: number, ended = 0): Promise<void> {
  await waitFor(`question ${count}`, () => {
    const file = join(dataDir, 'activity.log')
    const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
    return lines.filter((line) => line.includes('approval.asked')).length === count && lines.filter((line) => line.includes('"profile.rename"')).length >= ended
  })
}

test('a new token takes a second line and ends the calls with the old one', async (t) => {
  const terminal = await setUp(t)
  const file = join(terminal.dataDir, 'api-token')
  const mcp = await startMcp(t, { port: terminal.agent.port, env: { TABGANGER_TOKEN_FILE: file } })
  assert.match(await mcp.ok('profiles'), /work/)
  const call = askToRename(terminal, 'work', 'new')
  await terminal.shows('Question 1: ')

  await terminal.answers(['token new', 'token new'], `leaves the token as it is.\n${TOO_FAST}`)
  assert.deepEqual([tokenIn(terminal), await status(terminal)], [TOKEN, 200])
  await read()
  await terminal.answers('yes', `The token stays as it was. ${NOT_RUN}`)
  assert.deepEqual([tokenIn(terminal), await status(terminal)], [TOKEN, 200])

  await startToken(terminal)
  await read()
  const before = terminal.stdout.length
  await terminal.answers('token  new', `There is a new token. Token file: ${file}\n`)
  const token = tokenIn(terminal)
  assert.notEqual(token, TOKEN)
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual([await status(terminal), await status(terminal, token)], [401, 200])
  assert.equal(await call, 'unauthorized')
  await terminal.shows('Question 1 has ended: the token was changed.\n', before)
  assert.ok(!terminal.stdout.includes(token))
  assert.deepEqual(readdirSync(terminal.dataDir).filter((name) => name.startsWith('api-token')), ['api-token'])
  assert.match(await mcp.ok('profiles'), /work/)
})

test('a start that waited for the data folder has the token of the file', async (t) => {
  const first = await setUp(t)
  const terminal = new TerminalProcess(t, { dataDir: first.dataDir })
  await terminal.shows('Waiting for it to end')
  await startToken(first)
  await read()
  await first.answers('token new', 'There is a new token.')
  first.type('stop')
  await first.exited
  await terminal.ready()
  const token = tokenIn(first)
  assert.notEqual(token, TOKEN)
  const before = terminal.stdout.length
  await terminal.answers(['token show', 'nonsense'], 'There is no such command.')
  assert.equal(terminal.stdout.slice(before).replace(/There is no such command.*\n/, ''), `${token}\nThe token stays in this window until you clear the window.\n`)
  assert.equal(await status(terminal, token), 200)
})

test('another line with the word token makes no new token', async (t) => {
  const terminal = await setUp(t)
  await startToken(terminal)
  await read()
  await terminal.answers('token show', `The token stays as it was. ${NOT_RUN}`)
  assert.deepEqual([tokenIn(terminal), await status(terminal)], [TOKEN, 200])
})

test('a token file that can not be replaced leaves the old token', async (t) => {
  const terminal = await setUp(t)
  await startToken(terminal)
  await read()
  chmodSync(terminal.dataDir, 0o500)
  await terminal.answers('token new', 'The token file could not be replaced. The token stays as it was. Check that you can write to its folder and that the disk is not full.\n')
  chmodSync(terminal.dataDir, 0o700)
  assert.deepEqual([tokenIn(terminal), await status(terminal)], [TOKEN, 200])
})

test('a stop right behind the new token puts the old one back into the file', async (t) => {
  const terminal = await setUp(t)
  await startToken(terminal)
  await read()
  terminal.type('token new', 'stop')
  assert.deepEqual(await terminal.exited, CLEAN)
  assert.match(terminal.stdout, /\nThe token stays as it was\. The token file holds it again\.\n/)
  assert.equal(tokenIn(terminal), TOKEN)
})

test('the token is printed by one line alone and never logged', async (t) => {
  const terminal = await setUp(t, ['work'], { args: ['--verbose'] })
  const file = join(terminal.dataDir, 'api-token')
  const shown = `${TOKEN}\nThe token stays in this window until you clear the window.\n`
  const differs = "The token file does not hold this token, so an agent that reads the file can't get in. Type `token new` to make one for both.\n"
  const show = async (): Promise<string> => {
    const before = terminal.stdout.length
    await terminal.answers(['token show', 'nonsense'], 'There is no such command.')
    return terminal.stdout.slice(before).replace(/There is no such command.*\n/, '')
  }
  assert.equal(await show(), shown)
  writeFileSync(file, 'x'.repeat(40))
  assert.equal(await show(), shown + differs)

  await startToken(terminal)
  await read()
  await terminal.answers('token new', 'There is a new token.')
  const token = tokenIn(terminal)
  assert.match(token, TOKEN_LINE)
  assert.equal(await show(), shown.replace(TOKEN, token))
  assert.equal(await status(terminal, token), 200)
  terminal.type('stop')
  await terminal.exited
  assert.match(terminal.stderr, / info api /)
  assert.ok(!terminal.stderr.includes(token) && !terminal.stderr.includes(TOKEN))
  assert.ok(!readFileSync(join(terminal.dataDir, 'profiles.json'), 'utf8').includes(token))
})

test('the port moves and the reply says what follows from it', async (t) => {
  const terminal = await setUp(t)
  const port = pickPort()
  await terminal.answers(
    `port ${port}`,
    `The API is now at http://127.0.0.1:${port}/v1.\nThis holds until Tabganger stops. Use \`--port\` to start with this port. Agents need the new address: \`TABGANGER_URL=http://127.0.0.1:${port}\`. The old port is free now, so an agent that still calls it can give its token to another program.\n`,
  )
  await assert.rejects(terminal.agent.call('GET', '/status'))
  const answer = await fetch(`http://127.0.0.1:${port}/v1/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  assert.equal(answer.status, 200)
  await terminal.answers('status', `\nAPI: http://127.0.0.1:${port}/v1\n`)
  await terminal.answers(`port ${port}`, `The API is already at http://127.0.0.1:${port}/v1.\n`)
})

test('a port in use leaves the API where it is', async (t) => {
  const terminal = await setUp(t)
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => void server.close())
  const { port } = server.address() as AddressInfo
  const before = terminal.stdout.length
  await terminal.answers(`port ${port}`, `Port ${port} is in use by another program. The API is still at port ${terminal.agent.port}.\n`)
  await terminal.answers('status', `\nAPI: http://127.0.0.1:${terminal.agent.port}/v1\n`)
  assert.ok(!terminal.stdout.slice(before).includes(`127.0.0.1:${port}`))
  assert.equal(await status(terminal), 200)
})

test('the user sets the default profile and status follows it', async (t) => {
  const terminal = await setUp(t, ['work', 'my lab', 'none'])
  await terminal.answers('status', 'asks before a form or a post is sent\nDefault profile: none\nScreenshot folder: ')
  await terminal.answers('default WORK', 'The default profile is now work. This holds until Tabganger stops.\n')
  await terminal.answers('profile rename work to lab-a', 'from now on.')
  await terminal.answers('status', '\nDefault profile: lab-a\n')
  await terminal.answers('default my lab', 'The default profile is now\n  | my lab\nThis holds until Tabganger stops.\n')
  await terminal.answers('status', '\nDefault profile:\n  | my lab\nScreenshot folder: ')

  // The word belongs to the command, also with a profile of that name.
  const id = await idOf(terminal, 'none')
  await terminal.answers('default none', `There is no default profile now. This holds until Tabganger stops. To choose the profile with the name none, type \`default ${id}\`.\n`)
  await terminal.agent.fails(400, 'bad_request', 'POST', '/capture', { body: { url: 'http://127.0.0.1:9/', format: 'png' } })
  await terminal.answers(`default ${id}`, 'The default profile is now none.')

  await startDelete(terminal, 'none')
  await read()
  await terminal.answers('none', 'The profile none is deleted.\n')
  assert.equal(terminal.stdout.split('\nThere is no default profile any more, because it was deleted.\n').length, 2)
  await terminal.answers('status', '\nDefault profile: none\n')
})

test('the end of the default profile is said once', async (t) => {
  const terminal = await setUp(t)
  await terminal.answers('default work', 'The default profile is now work.')
  await startDelete(terminal)
  await read()
  await terminal.answers('work', 'The profile work is deleted.\n')
  await terminal.answers('profile create lab-a', 'The profile lab-a is there.')
  await terminal.answers('status', '\nDefault profile: none\n')
  assert.equal(terminal.stdout.split('There is no default profile any more, because it was deleted.\n').length, 2)
})

test('the user sets the screenshot folder and status shows it', async (t) => {
  const home = tempDir(t)
  const terminal = await setUp(t, [], { env: { HOME: home, USERPROFILE: home } })
  const usual = join(home, 'Pictures', 'Tabganger')
  await terminal.answers('status', `\nScreenshot folder: ${usual}\n`)
  const until = 'This holds until Tabganger stops.\n'
  const made = `The folder was not there and was made. ${until}`
  await terminal.answers('captures ~/my shots', `Screenshot folder: ${home}/my shots\n${made}`)
  assert.ok(statSync(join(home, 'my shots')).isDirectory())
  await terminal.answers('status', `\nScreenshot folder: ${home}/my shots\n`)
  await terminal.answers('captures ~', `Screenshot folder: ${home}\n${until}`)
  // Taken from the folder of the start, which is the one of this test.
  const named = join(home, 'default')
  await terminal.answers(`captures ${relative(process.cwd(), named)}`, `Screenshot folder: ${named}\n${made}`)
  await terminal.answers('captures default', `Screenshot folder: ${usual}\n${made}`)

  const closed = join(home, 'closed')
  mkdirSync(closed, { mode: 0o500 })
  const refusal = "Tabganger can't write to this folder. Type `captures` with another one.\n"
  await terminal.answers(`captures ${closed}`, refusal)
  await terminal.answers(`captures ${closed}/below`, refusal)
  await terminal.answers(`captures ${terminal.dataDir}/shots`, 'This folder lies inside the data folder, which holds your logins. Type `captures` with another one.\n')
  assert.equal(existsSync(join(terminal.dataDir, 'shots')), false)
  await terminal.answers('status', `\nScreenshot folder: ${usual}\n`)
})

test('a screenshot folder can be typed as a shell writes it', async (t) => {
  const [home, here] = [tempDir(t), tempDir(t)]
  const terminal = await setUp(t, [], { env: { HOME: home, USERPROFILE: home }, first: startIn(t, here) })
  for (const folder of ['"~/my shots"', '~/my\\ shots']) {
    await terminal.answers(`captures ${folder}`, `Screenshot folder: ${home}/my shots\n`)
  }
  for (const [folder, answer] of [
    ['~/up\x1b[A', "This line holds a character that can't stand in the name of a folder, for example from an arrow key. Type `captures` with the folder again.\n"],
    ['~nobody/x', 'Tabganger does not know the home folder of another user. Type `captures` with the whole path.\n'],
    ["''", 'Type `captures` with a folder, for example `captures ~/Pictures/work`, or type `captures default`.\n'],
  ] as const) {
    await terminal.answers(`captures ${folder}`, answer)
  }
  await terminal.answers('status', `\nScreenshot folder: ${home}/my shots\n`)
  assert.deepEqual([readdirSync(home), readdirSync(here)], [['my shots'], []])
})

test('of several screenshot folders the last one that was typed stays', async (t) => {
  const root = tempDir(t)
  const terminal = await setUp(t, [])
  for (let round = 1; round <= 4; round++) {
    const folders = [1, 2, 3, 4, 5].map((n) => join(root, `round-${round}`, `shots-${n}`))
    const before = terminal.stdout.length
    terminal.type(...folders.map((folder) => `captures ${folder}`))
    const shown = await waitFor('five answers', () => {
      const lines = terminal.stdout.slice(before).match(/^(Screenshot folder|A later `captures` line has replaced this one): .*\n/gm) ?? []
      return lines.length === folders.length ? lines : null
    })
    const last = `Screenshot folder: ${folders.at(-1)}\n`
    assert.deepEqual(shown.sort(), [...folders.slice(0, -1).map(replacedLine), last])
    await terminal.answers('status', `\n${last}`)
  }
})

test('a screenshot folder whose check never ends does not hold up the next line', async (t) => {
  const [root, home] = [tempDir(t), tempDir(t)]
  const [marked, good] = [join(root, 'marked'), join(root, 'good')]
  const { first, held } = holdUp(t, marked, 'missing')
  const terminal = await setUp(t, [], { env: { HOME: home, USERPROFILE: home }, first })
  terminal.type(`captures ${marked}`)
  await held()
  await terminal.answers(`captures ${good}`, `Screenshot folder: ${good}\n`)
  await terminal.answers('status', `\nScreenshot folder: ${good}\n`)
  await terminal.answers('captures default', `Screenshot folder: ${join(home, 'Pictures', 'Tabganger')}\n`)
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, KILLED)
})

test('a screenshot folder whose check ends after a later line was typed is not taken', async (t) => {
  const root = tempDir(t)
  const [marked, good] = [join(root, 'marked'), join(root, 'good')]
  const { first, held } = holdUp(t, marked, 'missing', 1_000)
  const terminal = await setUp(t, [], { first })
  const before = terminal.stdout.length
  terminal.type(`captures ${marked}`)
  await held()
  await terminal.answers(`captures ${good}`, `Screenshot folder: ${good}\n`)
  const shown = await terminal.shows(/: .*marked\n/, before)
  assert.ok(shown.startsWith(`Screenshot folder: ${good}\n`) && shown.endsWith(`\n${replacedLine(marked)}`), shown)
  await terminal.answers('status', `\nScreenshot folder: ${good}\n`)
})

test('a screenshot folder that the engine has replaced by a later one is not shown as the folder in use', async (t) => {
  const root = tempDir(t)
  const [marked, good] = [join(root, 'marked'), join(root, 'good')]
  const { first, held } = holdUp(t, marked, 'there', 1_000)
  const terminal = await setUp(t, [], { first })
  const before = terminal.stdout.length
  terminal.type(`captures ${marked}`)
  await held()
  await terminal.answers(`captures ${good}`, `Screenshot folder: ${good}\n`)
  const shown = await terminal.shows(/: .*marked\n/, before)
  assert.ok(shown.startsWith(`Screenshot folder: ${good}\n`) && shown.endsWith(`\n${replacedLine(marked)}`), shown)
  await terminal.answers('status', `\nScreenshot folder: ${good}\n`)
})

test('a good screenshot folder is not taken when a line that is refused follows it', async (t) => {
  const [root, home] = [tempDir(t), tempDir(t)]
  const [dataDir, good] = [join(root, 'data'), join(root, 'good')]
  mkdirSync(dataDir)
  const { first, held } = holdUp(t, good, 'missing', 300)
  const terminal = await setUp(t, [], { dataDir, env: { HOME: home, USERPROFILE: home }, first })
  const before = terminal.stdout.length
  terminal.type(`captures ${good}`)
  await held()
  await terminal.answers(`captures ${dataDir}/shots`, INSIDE)
  await terminal.shows(replacedLine(good), before)
  // Time for an answer too many.
  await sleep(300)
  assert.equal(terminal.stdout.slice(before), INSIDE + replacedLine(good))
  await terminal.answers('status', `\nScreenshot folder: ${join(home, 'Pictures', 'Tabganger')}\n`)
})

test('lines with the same screenshot folder get their answers in the order in which they were typed', async (t) => {
  const root = tempDir(t)
  const [dataDir, good] = [join(root, 'data'), join(root, 'good')]
  const inside = join(dataDir, 'shots')
  mkdirSync(dataDir)
  const { first, looks } = holdUp(t, [good, inside], 'missing', 300)
  const terminal = await setUp(t, [], { dataDir, first })
  for (const [folder, answer] of [
    [good, `Screenshot folder: ${good}\nThe folder was not there and was made. This holds until Tabganger stops.\n`],
    [inside, INSIDE],
  ] as const) {
    const [before, seen] = [terminal.stdout.length, looks()]
    terminal.type(`captures ${folder}`)
    await waitFor('the look at the folder', () => looks() > seen)
    terminal.type(`captures ${folder}`)
    await terminal.shows(answer, before)
    await sleep(300)
    assert.equal(terminal.stdout.slice(before), replacedLine(folder) + answer)
    await terminal.answers('status', `\nScreenshot folder: ${good}\n`)
  }
})

test('the line about a later screenshot folder waits below a question and shows what a terminal would act on', async (t) => {
  const root = tempDir(t)
  // Turns the direction of the text after it.
  const [marked, good] = [join(root, 'a\u202eb'), join(root, 'good')]
  const { first, held } = holdUp(t, marked, 'missing', 500)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${marked}`)
  await held()
  await terminal.answers(`captures ${good}`, 'This holds until Tabganger stops.\n')
  const before = terminal.stdout.length
  await terminal.answers('token new', 'leaves the token as it is.\n')
  // The check ends while the question waits.
  await sleep(1_500)
  const shown = terminal.stdout.slice(before)
  assert.ok(shown.startsWith('This makes a new token.') && shown.endsWith('leaves the token as it is.\n'), shown)
  const replaced = replacedLine(join(root, 'a[U+202E]b'))
  assert.equal(await terminal.answers('no', replaced), `The token stays as it was. ${NOT_RUN}${replaced}`)
})

test('the line about a screenshot folder that had waited for a check waits below a question too', async (t) => {
  const root = tempDir(t)
  const [one, two, three, four] = ['one', 'two', 'three', 'four'].map((name) => join(root, name)) as [string, string, string, string]
  const { first, looks } = holdUp(t, [one, two], 'missing', 1_500)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${one}`, `captures ${two}`)
  await waitFor('two looks', () => looks() >= 2)
  const before = terminal.stdout.length
  await terminal.answers([`captures ${three}`, `captures ${four}`, 'token new'], 'leaves the token as it is.\n')
  // Both checks end while the question waits.
  await sleep(4_000)
  const shown = terminal.stdout.slice(before)
  assert.ok(shown.startsWith(`${CHECKS_FULL}${CHECKS_FULL}This makes a new token.`) && shown.endsWith('leaves the token as it is.\n'), shown)
  const answer = await terminal.answers('no', `Screenshot folder: ${four}\n`)
  assert.ok(answer.startsWith(`The token stays as it was. ${NOT_RUN}`) && answer.includes(replacedLine(three)), answer)
})

test('a third screenshot folder waits for one of two checks and only the last line goes on', async (t) => {
  const root = tempDir(t)
  const [one, two, three, four] = ['one', 'two', 'three', 'four'].map((name) => join(root, name)) as [string, string, string, string]
  const { first, held } = holdUp(t, [one, two], 'missing', 500)
  const terminal = await setUp(t, [], { first })
  const before = terminal.stdout.length
  terminal.type(`captures ${one}`, `captures ${two}`)
  await held()
  await terminal.answers(`captures ${three}`, CHECKS_FULL)
  await terminal.answers(`captures ${four}`, CHECKS_FULL)
  await terminal.shows(`Screenshot folder: ${four}\n`, before)
  const shown = await terminal.shows(replacedLine(two), before)
  assert.equal(shown.split(CHECKS_FULL).length, 3)
  assert.ok(shown.includes(replacedLine(one)) && shown.includes(replacedLine(three)), shown)
  assert.equal(existsSync(three), false)
  await terminal.answers('status', `\nScreenshot folder: ${four}\n`)
})

test('a third screenshot folder gets its turn when one of two checks ends and the other never does', async (t) => {
  const root = tempDir(t)
  const [dead, slow, third] = ['dead', 'slow', 'third'].map((name) => join(root, name)) as [string, string, string]
  const [never, later] = [holdUp(t, dead, 'missing'), holdUp(t, slow, 'missing', 300)]
  appendFileSync(later.first, `import ${JSON.stringify(pathToFileURL(never.first).href)}\n`)
  const terminal = await setUp(t, [], { first: later.first })
  terminal.type(`captures ${dead}`, `captures ${slow}`)
  await Promise.all([never.held(), later.held()])
  const before = terminal.stdout.length
  await terminal.answers(`captures ${third}`, CHECKS_FULL)
  await terminal.shows(`Screenshot folder: ${third}\n`, before)
  await terminal.answers('status', `\nScreenshot folder: ${third}\n`)
})

test('a third line with a screenshot folder that is being checked gets the result of that check', async (t) => {
  const root = tempDir(t)
  const [one, two] = [join(root, 'one'), join(root, 'two')]
  const { first, looks } = holdUp(t, [one, two], 'missing', 1_500)
  const terminal = await setUp(t, [], { first })
  const before = terminal.stdout.length
  terminal.type(`captures ${one}`, `captures ${two}`)
  await waitFor('two looks', () => looks() >= 2)
  terminal.type(`captures ${one}`)
  await terminal.shows(replacedLine(two), before)
  const shown = await terminal.shows(`Screenshot folder: ${one}\nThe folder was not there and was made. `, before)
  assert.ok(shown.includes(replacedLine(one)) && !shown.includes(CHECKS_FULL), shown)
  // Two looks for each folder.
  assert.equal(looks(), 4)
})

test('a screenshot folder that was refused is taken once Tabganger can write to it', async (t) => {
  const folder = join(tempDir(t), 'closed')
  mkdirSync(folder, { mode: 0o500 })
  const terminal = await setUp(t, [])
  await terminal.answers(`captures ${folder}`, "Tabganger can't write to this folder. Type `captures` with another one.\n")
  chmodSync(folder, 0o700)
  await terminal.answers(`captures ${folder}`, `Screenshot folder: ${folder}\n`)
})

test('a screenshot folder that does not answer takes one file thread however often it is typed', { skip: NO_PIPE }, async (t) => {
  const root = tempDir(t)
  const [marked, good] = [join(root, 'marked'), join(root, 'good')]
  const { first, held, looks } = holdUp(t, marked, 'missing', 'pipe')
  const terminal = await setUp(t, [], { first })
  terminal.type(...Array<string>(6).fill(`captures ${marked}`))
  await held()
  await terminal.answers('log', 'Activity log: ')
  await terminal.answers('status', 'No question is open.\n')
  await terminal.answers(`captures ${good}`, `Screenshot folder: ${good}\n`)
  assert.equal(looks(), 1)
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), KILLED)
})

test('six screenshot folders that do not answer take two file threads', { skip: NO_PIPE }, async (t) => {
  const root = tempDir(t)
  const folders = [1, 2, 3, 4, 5, 6].map((n) => join(root, `marked-${n}`))
  const { first, looks } = holdUp(t, folders, 'missing', 'pipe')
  const terminal = await setUp(t, [], { first })
  const before = terminal.stdout.length
  terminal.type(...folders.slice(0, 2).map((folder) => `captures ${folder}`))
  await waitFor('two looks', () => looks() === 2)
  await terminal.answers(`captures ${folders[2]}`, CHECKS_FULL)
  // Time for a second line about it.
  await sleep(300)
  assert.equal(terminal.stdout.slice(before), CHECKS_FULL)
  terminal.type(...folders.slice(3).map((folder) => `captures ${folder}`))
  await terminal.answers('log', 'Activity log: ')
  assert.equal(terminal.stdout.slice(before).split(CHECKS_FULL).length, 5)
  assert.equal(looks(), 2)
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), KILLED)
})

for (const [how, end] of [
  ['stop', (terminal: TerminalProcess) => terminal.type('stop')],
  ['Ctrl+C', ({ child }: TerminalProcess) => void child.kill('SIGINT')],
] as const) {
  test(`${how} ends Tabganger while a screenshot folder does not answer`, { skip: NO_PIPE }, async (t) => {
    const marked = join(tempDir(t), 'marked')
    const { first, held } = holdUp(t, marked, 'missing', 'pipe')
    const terminal = await setUp(t, [], { first })
    terminal.type(`captures ${marked}`)
    await held()
    const stopped = Date.now()
    end(terminal)
    assert.deepEqual(await endOf(terminal), KILLED)
    // The folder gets three seconds.
    const took = Date.now() - stopped
    assert.ok(took > 2_500 && took < 5_000, `${took} ms`)
    assert.ok(terminal.stdout.endsWith(STOPPING), terminal.stdout)
    assert.equal(existsSync(join(terminal.dataDir, 'engine.pid')), false)
    const next = await setUp(t, [], { dataDir: terminal.dataDir })
    next.type('stop')
    assert.deepEqual(await next.exited, CLEAN)
  })
}

test('a screenshot folder that is only slow does not get Tabganger killed at the end', async (t) => {
  const marked = join(tempDir(t), 'marked')
  const { first, held } = holdUp(t, marked, 'missing', 100)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${marked}`)
  await held()
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), CLEAN)
})

test('a screenshot folder that needs 1.5 seconds does not get Tabganger killed at the end', async (t) => {
  const marked = join(tempDir(t), 'marked')
  const { first, held } = holdUp(t, marked, 'missing', 750)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${marked}`)
  await held()
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), CLEAN)
})

test('a screenshot folder that waits for a check is not made after stop', async (t) => {
  const root = tempDir(t)
  const [one, two, three, four] = ['one', 'two', 'three', 'four'].map((name) => join(root, name)) as [string, string, string, string]
  // Two looks at each folder, so each needs 2 seconds. That is less than the three seconds that the end waits.
  const { first, looks } = holdUp(t, [one, two, three, four], 'missing', 1_000)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${one}`, `captures ${two}`, `captures ${three}`, `captures ${four}`)
  await waitFor('two looks', () => looks() >= 2)
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), CLEAN)
  assert.deepEqual([three, four].map((folder) => existsSync(folder)), [false, false])
  assert.ok(terminal.stdout.endsWith(STOPPING), terminal.stdout)
})

test('a captures line right before stop prints nothing below the line about stopping', async (t) => {
  const terminal = await setUp(t, [])
  terminal.type(`captures ${join(tempDir(t), 'shots')}`, 'stop')
  assert.deepEqual(await endOf(terminal), CLEAN)
  assert.ok(terminal.stdout.endsWith(STOPPING), terminal.stdout)
})

test('a stop that fails ends Tabganger while a screenshot folder does not answer', { skip: NO_PIPE }, async (t) => {
  const marked = join(tempDir(t), 'marked')
  const { first, held } = holdUp(t, marked, 'missing', 'pipe')
  const engine = pathToFileURL(join(import.meta.dirname, '../../src/engine.ts')).href
  appendFileSync(first, `const { Engine } = await import(${JSON.stringify(engine)})\nEngine.prototype.stop = () => Promise.reject(new Error('made by the test'))\n`)
  const terminal = await setUp(t, [], { first })
  terminal.type(`captures ${marked}`)
  await held()
  terminal.type('stop')
  assert.deepEqual(await endOf(terminal), KILLED)
  assert.match(terminal.stderr, /the shutdown failed error=Error\n/)
})

test('the start takes a default profile and a screenshot folder', async (t) => {
  const first = await setUp(t, ['work', 'my lab'])
  first.type('stop')
  await first.exited
  const folder = join(tempDir(t), 'shots')
  const terminal = await setUp(t, [], { dataDir: first.dataDir, args: ['--default-profile', 'My lab', '--capture-dir', folder] })
  await terminal.answers('status', `\nDefault profile:\n  | my lab\nScreenshot folder: ${folder}\n`)
  assert.ok(statSync(folder).isDirectory())
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
})

test('a tilde in --capture-dir is the home folder', async (t) => {
  const [home, here] = [tempDir(t), tempDir(t)]
  const terminal = await setUp(t, [], { env: { HOME: home, USERPROFILE: home }, first: startIn(t, here), args: ['--capture-dir=~/shots'] })
  await terminal.answers('status', `\nScreenshot folder: ${home}/shots\n`)
  assert.deepEqual(readdirSync(here), [])
})

test('a tilde in --data-dir is the home folder', async (t) => {
  const [home, here] = [tempDir(t), tempDir(t)]
  const terminal = await setUp(t, [], { env: { HOME: home, USERPROFILE: home }, first: startIn(t, here), args: ['--data-dir=~/d'] })
  assert.ok(terminal.stdout.includes(`\nData folder: ${home}/d\n`), terminal.stdout)
  assert.deepEqual([readdirSync(home), readdirSync(here)], [['d'], []])
})

test('a value that begins with a dash is taken behind an equals sign', async (t) => {
  const none = new TerminalProcess(t, { args: ['--default-profile=-x'] })
  assert.deepEqual(await none.exited, REFUSED)
  assert.equal(none.stderr, 'There is no profile with the name given in --default-profile. Choose another one or leave the option out.\n')

  const here = tempDir(t)
  const terminal = await setUp(t, [], { first: startIn(t, here), args: ['--capture-dir=-x'] })
  await terminal.answers('status', `\nScreenshot folder: ${here}/-x\n`)
  assert.ok(statSync(join(here, '-x')).isDirectory())
})

test('a default profile that is not there ends the start before the API opens', async (t) => {
  const dataDir = join(tempDir(t), 'data')
  // The port is in use, so a start that came as far as the API would say so.
  const other = await setUp(t, [])
  const terminal = new TerminalProcess(t, { dataDir, port: other.agent.port, args: ['--default-profile', 'nobody'] })
  assert.deepEqual(await terminal.exited, REFUSED)
  assert.equal(terminal.stderr, 'There is no profile with the name given in --default-profile. Choose another one or leave the option out.\n')
  assert.equal(terminal.stdout, '')
  assert.equal(existsSync(join(dataDir, 'engine.pid')), false)
})

test('a screenshot folder that can not be used ends the start', async (t) => {
  const dataDir = join(tempDir(t), 'data')
  const inside = new TerminalProcess(t, { dataDir, args: [`--capture-dir=${dataDir}/shots`] })
  assert.deepEqual(await inside.exited, { code: 2, signal: null })
  assert.equal(inside.stderr, `The capture folder is inside the data folder ${dataDir}. Choose another one with --capture-dir.\n`)

  const closed = tempDir(t)
  chmodSync(closed, 0o500)
  const terminal = new TerminalProcess(t, { dataDir, args: ['--capture-dir', join(closed, 'shots')] })
  assert.deepEqual(await terminal.exited, REFUSED)
  assert.ok(terminal.stderr.endsWith(`\nTabganger can't write to the screenshot folder ${closed}/shots. Choose another one with \`--capture-dir\`.\n`), terminal.stderr)
  assert.equal(terminal.stdout, '')
  assert.equal(existsSync(join(dataDir, 'engine.pid')), false)
})

test('log prints the path and the last ten lines in full behind the gutter', async (t) => {
  const name = 'Question 3 allowed.'
  const terminal = await setUp(t, [name])
  const file = join(terminal.dataDir, 'activity.log')
  await terminal.answers('log', `Activity log: ${file}\nNothing was written into it yet.\n`)

  const id = await idOf(terminal, name)
  const address = `https://forum.example/${'a-long-address/'.repeat(8)}`
  const entry = (n: number): string => JSON.stringify({ time: '2026-12-28T10:00:00.000Z', profileId: id, profile: name, action: 'navigate', url: address, tabId: `t_${n}`, outcome: 'timeout' })
  // Longer than the part of the file that is read.
  writeFileSync(file, Array.from({ length: 400 }, (_, n) => `${entry(n)}\n`).join(''), { mode: 0o600 })
  assert.equal((await terminal.agent.call('POST', '/profiles', { body: { name: 'lab-a' } })).status, 201)
  await waitFor('the line of the call', () => readFileSync(file, 'utf8').includes('"profile.create"'))

  const before = terminal.stdout.length
  await terminal.answers('log', /"profile\.create[\s\S]*\n$/)
  const [first, ...lines] = terminal.stdout.slice(before).trimEnd().split('\n')
  assert.equal(first, `Activity log: ${file}`)
  for (const line of lines) assert.ok(line.startsWith('  | ') && line.length <= 80, line)
  const text = lines.map((line) => line.slice(4)).join('')
  assert.equal(text, readFileSync(file, 'utf8').trimEnd().split('\n').slice(-10).join(''))
  assert.ok(text.startsWith(entry(391)))
})

test('something else in the place of the log is not read and holds nothing up', async (t) => {
  for (const [what, put] of [
    ['a link', (file: string) => symlinkSync('/etc/hostname', file)],
    ['a pipe', (file: string) => void execFileSync('mkfifo', [file])],
    ['a folder', (file: string) => mkdirSync(file)],
  ] as const) {
    const terminal = await setUp(t, [])
    const file = join(terminal.dataDir, 'activity.log')
    put(file)
    await terminal.answers('log', `Activity log: ${file}\nIt can't be read. Its place must hold a regular file that you can read.\n`)
    await terminal.answers('hello', 'There is no such command.')
    assert.equal(await status(terminal), 200, what)
  }
})

test('browser install does nothing when the browser is there', async (t) => {
  const terminal = await setUp(t, [])
  const before = terminal.stdout.length
  await terminal.answers('browser install', 'The browser is there already.\n')
  await terminal.answers('status', 'The browser is ready.\n')
  assert.doesNotMatch(terminal.stdout.slice(before), /ownload/)
})

test('a second try of the download counts from its start again', async (t) => {
  const size = 100_000_000
  let isBroken = true
  const server = createServer((_request, response) => {
    response.on('error', () => {})
    response.setHeader('Content-Length', size)
    // The first try breaks off behind its middle. The second one stays at 25 percent.
    response.write(Buffer.alloc(size * (isBroken ? 0.55 : 0.25)), () => {
      if (isBroken) setTimeout(() => response.destroy(), 300)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(t, () => {
    server.close()
    server.closeAllConnections()
  })
  const terminal = await setUp(t, [], {
    overrides: { browsersDir: join(tempDir(t), 'browsers') },
    env: { TEST_DOWNLOAD_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  })
  const failed = 'The download of the browser failed. Type `browser install` to try once more.\n'
  assert.match(await terminal.shows(failed), /Downloading the browser: 50 percent\n/)
  await terminal.answers('status', failed)
  isBroken = false
  const before = terminal.stdout.length
  await terminal.answers('browser install', 'Downloading the browser: 20 percent\n')
  assert.match(terminal.stdout.slice(before), /^The browser is missing\. Its download starts now\.\nDownloading the browser: 10 percent\n/)
  await terminal.answers('browser install', /^The download runs already \(2\d percent\)\.\n$/)
  terminal.type('stop')
  assert.deepEqual(await terminal.exited, CLEAN)
})
