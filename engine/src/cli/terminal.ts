import { existsSync, realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { lastLines } from '../activity.ts'
import { captureFolder, isInside } from '../capture.ts'
import type { EngineConfig } from '../engine.ts'
import { EngineError, FatalError } from '../errors.ts'
import { nameKey } from '../names.ts'
import { dataPaths, defaultCaptureDir } from '../paths.ts'
import type { ApprovalClosedReason, Command, EngineMessage, ProfileView, ReplyMessage, SettingsFields, StateMessage } from '../protocol.ts'
import type { RunnerOverrides } from '../runner.ts'
import { Runner } from '../runner.ts'
import { heldToken, randomToken, replaceToken } from '../token-file.ts'
import { typedFolder } from './folder.ts'
import type { NumberedQuestion } from './question.ts'
import { endedLine, hasDetails, questionLines, waitingLine } from './question.ts'
import { quoted, sentence, visible } from './visible.ts'

/** Two lines pasted together must not allow a question that nobody has read. */
const READ_MS = 1_000
/** How long the terminal waits for the line that confirms. */
const CONFIRM_MS = 60_000
/** How many lines of the activity log are shown. */
const LOG_LINES = 10
/** How many folders are checked at a time. One that does not answer keeps a file thread of Node, and there are four. */
const MOST_CHECKS = 2
const MOST_COLUMNS = 100
/** Some terminals do not know their size. */
const UNKNOWN_COLUMNS = 80

const HELP = `help                    show these lines
status                  the version, the address, the browser, the profiles,
                        the settings and the open questions
profile list            the profiles with their state
profile create <name>   create a profile
profile create-chrome <name>
                        create a profile that runs in the Google Chrome
                        of this computer
profile open <name>     open its window, so that you can log in by hand
profile close <name>    close its tabs and its browser
profile headless <name> on|off
                        run it without a window when an agent needs it,
                        or with one again
profile ask <name> on|off
                        ask you before a form or a post is sent, or do not
profile rename <name> to <new name>
                        give it another name
profile delete <name>   delete it with its logins, after a second line
default <name>          the profile for a capture that names none
default none            have no such profile
captures <folder>       save captures in this folder. One that is called
                        default is typed ./default
captures default        save them in the usual folder again
port <number>           move the API to another port
token show              print the token of the API
token new               make a new token, after a second line
log                     the activity log: its path and its last lines
browser install         try the download of the browser again
show <n>                put question n on the screen, in full
allow <n>, deny <n>     answer question n, which must be the one on the screen
stop                    stop Tabganger, the same as Ctrl+C`

const DOWNLOAD_FAILED = 'The download of the browser failed. Type `browser install` to try once more.'

const FOLDER_FAULTS = {
  character: "This line holds a character that can't stand in the name of a folder, for example from an arrow key. Type `captures` with the folder again.",
  empty: 'Type `captures` with a folder, for example `captures ~/Pictures/work`, or type `captures default`.',
  user: 'Tabganger does not know the home folder of another user. Type `captures` with the whole path.',
}

const CHECKS_FULL = 'Two folders are still being checked. This line waits for one of them. If neither answers, stop Tabganger and start it again.'
const UNTIL_STOP = 'This holds until Tabganger stops.'
const NO_TOKEN_CHANGE = 'The token stays as it was.'

const ENDINGS: Record<ApprovalClosedReason, string> = {
  timeout: 'nobody answered in time',
  client_gone: 'the agent hung up',
  tab_closed: 'the tab was closed',
  profile_closed: 'the profile was deleted or closed',
  stale: 'the page changed or the profile got another name',
  token_changed: 'the token was changed',
  shutdown: 'Tabganger stops',
}

/** The union without the id, which the terminal adds. */
type Order<C = Command> = C extends Command ? Omit<C, 'id'> : never

interface OpenQuestion extends NumberedQuestion {
  wasShown: boolean
  /** The user's answer is on its way to the engine. Resolves to whether the engine took it. */
  answer: Promise<boolean> | null
}

/** What a line of the user has to be confirmed with, and what waits until that is over. */
interface Confirming {
  confirms: (line: string) => boolean
  run: () => void
  /** Says that nothing has happened. */
  kept: string
  /** Since when it is on the screen. */
  since: number
  timer: NodeJS.Timeout
  /** Texts with words of an agent that came in the meantime. */
  held: string[]
  /** Questions of agents that came in the meantime. */
  arrived: OpenQuestion[]
}

type FolderCheck = 'inside' | 'closed' | 'there' | 'made'

interface Settings {
  config: EngineConfig
  browsersDir: string
  tokenFile: string
  isCaptureDirGiven: boolean
}

/** A person in a terminal in front of the engine: lines of text out, commands in. */
export class Terminal {
  readonly #runner: Runner
  readonly #replies = new Map<string, (reply: ReplyMessage) => void>()
  /** By number, in the order in which they came. */
  readonly #questions = new Map<number, OpenQuestion>()
  /** Lines that were typed before the engine was ready. Null from then on. */
  #early: string[] | null = []
  #config: { dataDir: string; tokenFile: string } = { dataDir: '', tokenFile: '' }
  readonly #confirmMs: number
  #confirming: Confirming | null = null
  /** What the engine uses now. Its state does not hold these. */
  #token = ''
  #captureDir = ''
  /** How many `captures` lines named a folder. The check of a folder takes a while and the last line decides. */
  #captureLines = 0
  /** The checks of folders that are under way. Lines with the same folder share one. */
  readonly #checks = new Map<string, Promise<FolderCheck>>()
  #defaultId: string | null = null
  /** The port of the last address that was printed. */
  #port = 0
  #state: StateMessage | null = null
  #lastNumber = 0
  #lastId = 0
  /** The question that can be answered and since when it is on the screen. */
  #onScreen: { question: OpenQuestion; since: number } | null = null
  #browserBefore: StateMessage['browser']['status'] | null = null
  /** The last part of the download that was printed, in tenths. */
  #tenths = 0

  constructor(overrides: RunnerOverrides, confirmMs = CONFIRM_MS) {
    this.#confirmMs = confirmMs
    this.#runner = new Runner(
      {
        message: (message) => this.#onMessage(message),
        fatal: ({ message }) => process.stderr.write(`${visible(message)}\n`),
        stopping: () => {
          if (this.#confirming) this.#endConfirming(this.#confirming.kept)
          if (this.#early === null) this.#print('Tabganger is stopping. It closes its browsers first.')
        },
        waiting: (limitMs) =>
          this.#print(`Another Tabganger uses this data folder. Waiting for it to end, ${Math.ceil(limitMs / 1000)} seconds at most.`),
      },
      overrides,
    )
    process.stdout.on('error', () => this.#runner.shutdown('stdout closed'))
    // Without a listener the next line of the log would crash the engine.
    process.stderr.on('error', () => {})
    process.stdin.on('error', () => this.#runner.shutdown('stdin closed'))
    // The terminal keeps its own line editing and Ctrl+C stays a signal.
    const reader = createInterface({ input: process.stdin, terminal: false })
    reader.on('line', (line) => {
      // The start can wait for the data folder. `stop` must not wait with it.
      if (this.#early && wordsOf(line).command !== 'stop') this.#early.push(line)
      else this.#onLine(line)
    })
    reader.on('close', () => this.#runner.shutdown('stdin closed'))
  }

  /** `settings` creates the token file and can fail like the start itself. */
  start(settings: () => Settings): void {
    this.#runner.track(
      (async () => {
        try {
          const { config, browsersDir, tokenFile, isCaptureDirGiven } = settings()
          this.#config = { dataDir: config.dataDir, tokenFile }
          this.#token = config.token
          this.#captureDir = config.captureDir
          // The engine itself refuses a folder inside the data folder.
          if (isCaptureDirGiven && (await tryCaptureFolder(config.captureDir, config.dataDir)) === 'closed') {
            return this.#refuse(`Tabganger can't write to the screenshot folder ${visible(config.captureDir)}. Choose another one with \`--capture-dir\`.`)
          }
          // An engine that starts after the stop would never be stopped.
          if (this.#runner.stopping) return
          const engine = await this.#runner.start(config, browsersDir)
          if (engine) this.#token = engine.token
          this.#defaultId = engine?.defaultProfileId ?? null
          engine?.sendState()
        } catch (error) {
          if (error instanceof EngineError) return this.#refuse(visible(error.message))
          if (!(error instanceof FatalError)) throw error
          this.#runner.fail(error)
        }
      })(),
    )
  }

  /** Ends the start because of a setting. */
  #refuse(message: string): void {
    process.stderr.write(`${message}\n`)
    this.#runner.shutdown('settings', { code: 1 })
  }

  // What the engine says

  #onMessage(message: EngineMessage): void {
    switch (message.type) {
      case 'state':
        return this.#onState(message)
      case 'reply':
        this.#replies.get(message.id)?.(message)
        this.#replies.delete(message.id)
        return
      case 'approval.request':
        return this.#onQuestion({ number: ++this.#lastNumber, request: message, wasShown: false, answer: null })
      case 'approval.closed': {
        const question = [...this.#questions.values()].find(({ request }) => request.requestId === message.requestId)
        if (question) this.#onEnd(question, message.reason)
      }
    }
  }

  #onState(state: StateMessage): void {
    this.#state = state
    if (this.#runner.stopping) return
    if (this.#early !== null) {
      if (!state.api.listening) return this.#onNoPort(state.api.port)
      this.#printStart(state)
    }
    this.#onBrowser(state)
    if (this.#defaultId !== null && !state.profiles.some(({ id }) => id === this.#defaultId)) {
      this.#defaultId = null
      this.#print('There is no default profile any more, because it was deleted.')
    }
    if (this.#early === null) return
    const early = this.#early
    this.#early = null
    for (const line of early) this.#onLine(line)
  }

  #onNoPort(port: number): void {
    const code = this.#runner.engine?.listenError ?? 'unknown'
    process.stderr.write(
      code === 'EADDRINUSE'
        ? `Port ${port} is in use, by another program or by another Tabganger. Stop it or start with \`--port\`. If an agent called this port in the meantime and the other program is not Tabganger, it has seen the token. To replace the token, delete \`${visible(this.#config.tokenFile)}\` and start again.\n`
        : `The engine can't listen on port ${port} (${code}). Choose another one with \`--port\`.\n`,
    )
    this.#runner.shutdown('no port', { code: 1 })
  }

  #printStart({ engine, api, profiles }: StateMessage): void {
    const { dataDir, tokenFile } = this.#config
    this.#port = api.port
    this.#print(`Tabganger ${engine.version}`)
    // Each path stays in one piece, so that it can be copied. The user chose the folder.
    this.#print(`Data folder: ${visible(dataDir)}`)
    this.#print(`API: ${addressOf(api.port)}`)
    this.#print(`Token file: ${visible(tokenFile)}`)
    const silent = profiles.filter(({ askBeforeSubmit }) => !askBeforeSubmit)
    if (silent.length > 0) {
      this.#print(sentence(this.#width, ['No question before a form or a post is sent: ', ...silent.slice(1).map(() => ', '), ''], ...silent.map(({ name }) => name)))
    }
    if (isInProject(dataDir)) {
      this.#print(
        'The data folder lies inside a project folder. An agent that works in that project can read the logins. Choose a folder outside it with `--data-dir`.',
      )
    }
    this.#print('Leave this window open. Type `help` for the commands and `stop` to end.')
  }

  #onBrowser({ browser: { status, progress } }: StateMessage): void {
    const before = this.#browserBefore
    this.#browserBefore = status
    if (status === 'missing') {
      if (before === 'installing') return
      this.#download()
    } else if (status === 'installing') {
      const tenths = Math.floor((progress ?? 0) * 10 + 1e-9)
      if (tenths <= this.#tenths) return
      this.#tenths = tenths
      this.#print(`Downloading the browser: ${tenths * 10} percent`)
    } else if (before === 'installing') {
      this.#print(status === 'ready' ? 'The browser is ready.' : DOWNLOAD_FAILED)
    }
  }

  #download(): void {
    this.#print('The browser is missing. Its download starts now.')
    this.#tenths = 0
    void this.#ask({ type: 'browser.install' })
  }

  // Questions

  #onQuestion(question: OpenQuestion): void {
    const isFirst = this.#questions.size === 0
    this.#questions.set(question.number, question)
    // The terminal's own question has to stay the last thing on the screen.
    if (this.#confirming) this.#confirming.arrived.push(question)
    else if (isFirst) this.#show(question, false)
    else this.#print(waitingLine(question, this.#width))
  }

  #onEnd(question: OpenQuestion, reason: ApprovalClosedReason): void {
    const { number, wasShown } = question
    const how = reason === 'timeout' ? 'ran out before it was shown.' : `ended before it was shown: ${ENDINGS[reason]}.`
    const line = wasShown ? `Question ${number} has ended: ${ENDINGS[reason]}.` : endedLine(question, this.#width, how)
    this.#printBehind(line)
    this.#remove(question)
  }

  #remove(question: OpenQuestion): void {
    this.#questions.delete(question.number)
    if (this.#onScreen?.question === question) this.#onScreen = null
    // A moment later, because several questions can end at once.
    setImmediate(() => this.#showNext())
  }

  #showNext(): void {
    const [next] = this.#questions.values()
    if (next && !this.#onScreen && !this.#confirming) this.#show(next, false)
  }

  #show(question: OpenQuestion, full: boolean): void {
    const before = this.#onScreen?.question
    question.wasShown = true
    // The bell of the terminal.
    this.#print(`${questionLines(question, { width: this.#width, full }).join('\n')}\x07`)
    this.#onScreen = { question, since: performance.now() }
    if (before && before !== question) this.#print(waitingLine(before, this.#width))
  }

  async #answer(rest: string, allow: boolean): Promise<void> {
    const word = allow ? 'allow' : 'deny'
    const question = this.#numbered(word, rest)
    if (!question) return
    const { number, request } = question
    if (question.answer) {
      // The engine did not take the first one, so this line is looked at like any other.
      if (!(await question.answer)) return this.#answer(rest, allow)
      return this.#printBehind(`Question ${number} was already answered. This line changed nothing.`)
    }
    if (this.#onScreen?.question !== question) {
      return this.#printBehind(`Question ${number} is not on the screen. Type \`show ${number}\` first.`)
    }
    if (allow && !hasDetails(request)) {
      return this.#printBehind(`The details of question ${number} did not arrive, so you can only deny it.`)
    }
    if (allow && performance.now() - this.#onScreen.since < READ_MS) {
      return this.#printBehind(`Question ${number} has just appeared. Read it, then type the line again.`)
    }
    const asked = this.#ask({ type: 'approval.resolve', requestId: request.requestId, allow })
    question.answer = asked.then(({ ok }) => ok)
    const reply = await asked
    if (!reply.ok) {
      question.answer = null
      return this.#printBehind(visible(reply.error.message))
    }
    const what = request.summary.post === true ? 'the post' : 'the form'
    const after =
      allow && request.kind === 'submit' ? ` The engine does not send ${what} if the page has changed. Then the agent is told and this window shows nothing.` : ''
    this.#printBehind(`Question ${number} ${allow ? 'allowed' : 'denied'}.${after}`)
    this.#remove(question)
  }

  /** The open question with the number behind a command. Says what is wrong when there is none. */
  #numbered(command: string, rest: string): OpenQuestion | null {
    if (!/^\d{1,9}$/.test(rest)) {
      this.#print(`Type the number of the question, for example \`${command} 3\`.`)
      return null
    }
    const question = this.#questions.get(Number(rest))
    if (!question) this.#printBehind(`No question ${Number(rest)} is open.`)
    return question ?? null
  }

  // A line that confirms

  /** Asks for a line before the work is done. The last question of this kind has to be over. */
  #confirm(text: string, { confirms, run, kept }: Pick<Confirming, 'confirms' | 'run' | 'kept'>): void {
    this.#print(text)
    const timer = setTimeout(() => this.#endConfirming(`No answer came in time. ${kept}`), this.#confirmMs)
    this.#confirming = { confirms, run, kept, since: performance.now(), timer, held: [], arrived: [] }
  }

  #onLineToConfirm(line: string, { confirms, run, kept, since }: Confirming): void {
    // Before the commands, because a profile can be called `stop`.
    if (confirms(line)) {
      // The rule of `allow`, for the same reason.
      if (performance.now() - since < READ_MS) return this.#print('The text above has only just appeared. Read it, then type the line again.')
      return this.#endConfirming(null, run)
    }
    // An answer to an agent and a stop are never held up.
    if (['stop', 'allow', 'deny', 'show'].includes(wordsOf(line).command)) return this.#endConfirming(kept, () => this.#run(line))
    this.#endConfirming(`${kept} The line that you typed was not run. Type it again to run it.`)
  }

  /** Prints a reply or a text with words of an agent, but never below a question of the terminal that is open. */
  #printBehind(text: string): void {
    if (this.#confirming) this.#confirming.held.push(text)
    else this.#print(text)
  }

  /** Does the work and then shows what agents have asked in the meantime. */
  #endConfirming(text: string | null, work = (): void => {}): void {
    if (!this.#confirming) return
    const { timer, held, arrived } = this.#confirming
    clearTimeout(timer)
    this.#confirming = null
    if (text !== null) this.#print(text)
    for (const line of held) this.#print(line)
    work()
    if (this.#runner.stopping) return
    this.#showNext()
    for (const question of arrived) {
      if (this.#questions.has(question.number) && this.#onScreen?.question !== question) this.#print(waitingLine(question, this.#width))
    }
  }

  // What the user types

  #onLine(line: string): void {
    if (this.#runner.stopping) return
    if (this.#confirming && line.trim() !== '') this.#onLineToConfirm(line.trim(), this.#confirming)
    else this.#run(line)
  }

  /** Never waits, so that an answer is not held up by a command before it. */
  #run(line: string): void {
    const { command, rest } = wordsOf(line)
    switch (command) {
      case '':
        return
      case 'help':
        return this.#print(HELP)
      case 'status':
        return this.#printStatus()
      case 'profile':
        return this.#onProfile(rest)
      case 'default':
        return this.#onDefault(rest)
      case 'captures':
        return this.#onCaptures(rest)
      case 'port':
        return this.#onPort(rest)
      case 'token':
        return this.#onToken(rest)
      case 'log':
        return void this.#printLog()
      case 'browser':
        return this.#onBrowserLine(rest)
      case 'show': {
        const question = this.#numbered(command, rest)
        return question ? this.#show(question, true) : undefined
      }
      case 'allow':
      case 'deny':
        return void this.#answer(rest, command === 'allow')
      case 'stop':
        return this.#runner.shutdown('command')
      default:
        this.#print('There is no such command. Type `help` for the list.')
    }
  }

  #onProfile(line: string): void {
    const { command, rest: name } = wordsOf(line)
    if (command === 'list') return this.#printProfiles()
    if (command === 'headless' || command === 'ask') return this.#onSwitch(command, name)
    if (command === 'rename') return this.#onRename(name)
    if (command !== 'create' && command !== 'create-chrome' && command !== 'open' && command !== 'close' && command !== 'delete') {
      return this.#print(
        'Type `profile list` or `profile create`, `profile create-chrome`, `profile open`, `profile close`, `profile headless`, `profile ask`, `profile rename` or `profile delete` with a name.',
      )
    }
    if (name === '') return this.#print(`Type the name of the profile, for example \`profile ${command} work\`.`)
    if (command === 'create') return void this.#create(name)
    if (command === 'create-chrome') return void this.#create(name, 'chrome')
    const profile = this.#named(name)
    if (!profile) return
    if (command === 'delete') return this.#onDelete(profile, name === profile.id)
    void (command === 'open' ? this.#open(profile) : this.#close(profile))
  }

  /** By name or by id. No name looks like an id. */
  #find(name: string): ProfileView | undefined {
    return this.#state?.profiles.find((one) => one.id === name || nameKey(one.name) === nameKey(name))
  }

  /** The same. Says so when there is none. */
  #named(name: string): ProfileView | null {
    const profile = this.#find(name)
    if (!profile) this.#print(this.#text`There is no profile with the name ${name}. Type \`profile list\` to see them.`)
    return profile ?? null
  }

  #onSwitch(command: 'headless' | 'ask', rest: string): void {
    // A name can hold spaces.
    const [, name, value] = /^(.*\S)\s+(on|off)$/su.exec(rest) ?? []
    if (name === undefined) {
      return this.#print(`Type \`profile ${command}\` with the name of the profile and \`on\` or \`off\`, for example \`profile ${command} work on\`.`)
    }
    const profile = this.#named(name)
    if (profile) void (command === 'headless' ? this.#setHeadless(profile, value === 'on') : this.#setAsk(profile, value === 'on'))
  }

  async #setAsk({ id }: ProfileView, askBeforeSubmit: boolean): Promise<void> {
    const reply = await this.#ask({ type: 'profiles.update', profileId: id, askBeforeSubmit })
    if (!reply.ok) return this.#printBehind(visible(reply.error.message))
    // The answers can come in another order than the lines and the profile can have a new name by then, so the text goes
    // by the profile in the answer.
    const { name, askBeforeSubmit: isAsking } = reply.result.profile as ProfileView
    const changed = isAsking === askBeforeSubmit ? [] : [this.#text`The setting of the profile ${name} was changed again while this command ran.`]
    if (isAsking) return this.#printBehind([...changed, this.#text`You are asked again before a form or a post of the profile ${name} is sent.`].join(' '))
    const back = this.#text`\`profile ask ${name} on\``
    this.#printBehind(
      [
        ...changed,
        this.#text`Forms and posts of the profile ${name} now go out without a question.`,
        'An upload of a file still asks.',
        `This stays after a restart until you type ${back.includes('\n') ? '`profile ask` with its name and `on`' : back}.`,
        'It counts from the next call. A question that is open now still waits for an answer.',
      ].join(' '),
    )
  }

  #onRename(rest: string): void {
    const form = 'Type `profile rename` with the name, the word `to` and the new name, for example `profile rename work to lab`.'
    if (this.#find(rest)) return this.#print(`The new name is missing. ${form}`)
    // Both names can hold the word too.
    const splits = [...rest.matchAll(/\sto(?=\s)/gu)].map(({ index }) => ({ from: rest.slice(0, index).trim(), to: rest.slice(index + 3).trim() }))
    const [first] = splits
    if (!first) return this.#print(form)
    if (splits.length === 1) {
      const profile = this.#named(first.from)
      return profile ? void this.#rename(profile, first.to) : undefined
    }
    const fitting = splits.flatMap(({ from, to }) => {
      const profile = this.#find(from)
      return profile ? [{ profile, to }] : []
    })
    const [one] = fitting
    if (!one) return this.#print('No profile has the name that stands before a `to` in this line. Type `profile list` to see them.')
    if (fitting.length === 1) return void this.#rename(one.profile, one.to)
    this.#print('More than one profile fits this line, so nothing was renamed:')
    for (const { profile } of fitting) this.#print(sentence(this.#width, ['- ', `: ${profile.id}`], profile.name))
    this.#print(`Type the id in place of the name, for example \`profile rename ${one.profile.id} to\` and the new name.`)
  }

  async #rename({ id, name }: ProfileView, to: string): Promise<void> {
    const reply = await this.#ask({ type: 'profiles.rename', profileId: id, name: to })
    if (!reply.ok) return this.#printBehind(visible(reply.error.message))
    const { name: stored } = reply.result.profile as ProfileView
    this.#printBehind(this.#text`The profile ${name} is now called ${stored}. Agents have to use the new name from now on.`)
  }

  #onDelete({ id, name }: ProfileView, byId: boolean): void {
    const text = byId
      ? this.#text`This deletes the profile ${name} with its logins. Type its id again to delete it. Any other line leaves it as it is.`
      : this.#text`This deletes the profile ${name} with its logins. Type its name again to delete it. Any other line leaves it as it is.`
    this.#confirm(text, {
      confirms: (line) => nameKey(line) === nameKey(name) || (byId && line === id),
      run: () => void this.#delete(id, name),
      kept: 'Nothing was deleted.',
    })
  }

  async #delete(id: string, name: string): Promise<void> {
    const profile = this.#find(id)
    // The user has confirmed the name and not the id.
    if (profile?.name !== name) return this.#print('The profile has another name now or is gone. Nothing was deleted.')
    const reply = await this.#ask({ type: 'profiles.delete', profileId: id })
    this.#printBehind(reply.ok ? this.#text`The profile ${name} is deleted.` : visible(reply.error.message))
  }

  async #setHeadless({ id, name }: ProfileView, headless: boolean): Promise<void> {
    const reply = await this.#ask({ type: 'profiles.update', profileId: id, headless })
    if (!reply.ok) return this.#printBehind(visible(reply.error.message))
    if (!headless) return this.#printBehind(this.#text`The profile ${name} runs with a window from its next start.`)
    const first = this.#text`The profile ${name} runs without a window from its next start.`
    this.#printBehind(`${first} ${this.#withCommand('Type', 'profile open', name, 'when you need the window, for example to log in.')}`)
  }

  async #create(name: string, browser?: 'chrome'): Promise<void> {
    const reply = await this.#ask({ type: 'profiles.create', name, ...(browser ? { browser } : {}) })
    if (!reply.ok) return this.#printBehind(visible(reply.error.message))
    const { name: stored } = reply.result.profile as ProfileView
    if (browser) {
      return this.#printBehind(
        this.#text`The profile ${stored} is there. It runs in the Google Chrome that is installed on this computer, with a data folder of its own. Open its window with \`profile open\` and its name to log in by hand.`,
      )
    }
    this.#printBehind(this.#text`The profile ${stored} is there. Open its window with \`profile open\` and its name to log in by hand.`)
  }

  async #open({ id, name }: ProfileView): Promise<void> {
    const reply = await this.#ask({ type: 'profile.open', profileId: id })
    if (!reply.ok) return this.#printBehind(reply.error.code === 'browser_missing' ? this.#browserText() : visible(reply.error.message))
    const texts = [this.#text`The window of the profile ${name} is open.`]
    // As it is now. The browser can have taken a while to start.
    if (this.#state?.profiles.find((one) => one.id === id)?.headless) {
      texts.push('The profile is set to run without a window.', this.#withCommand('Close it with', 'profile close', name, 'when you are done.'))
    }
    const closedTabs = reply.result.closedTabs as number
    if (closedTabs > 0) texts.push(closedTabs === 1 ? '1 tab of agents was closed.' : `${closedTabs} tabs of agents were closed.`)
    this.#printBehind(texts.join(' '))
  }

  async #close({ id, name }: ProfileView): Promise<void> {
    const reply = await this.#ask({ type: 'profile.close', profileId: id })
    this.#printBehind(reply.ok ? this.#text`The profile ${name} is closed.` : visible(reply.error.message))
  }

  // Settings

  /** Returns the result of the engine. Prints its reason and returns null when it did not take them. */
  async #update(settings: SettingsFields): Promise<Record<string, unknown> | null> {
    const reply = await this.#ask({ type: 'settings.update', ...settings })
    if (reply.ok) return reply.result
    this.#printBehind(visible(reply.error.message))
    return null
  }

  #onDefault(name: string): void {
    if (name === '') return this.#print('Type `default` with the name of a profile, for example `default work`, or type `default none`.')
    if (name === 'none') return void this.#setDefault(null)
    const profile = this.#named(name)
    if (profile) void this.#setDefault(profile)
  }

  async #setDefault(profile: ProfileView | null): Promise<void> {
    if (!(await this.#update({ defaultProfile: profile?.id ?? null }))) return
    this.#defaultId = this.#runner.engine?.defaultProfileId ?? null
    if (profile) return this.#printBehind(this.#text`The default profile is now ${profile.name}. This holds until Tabganger stops.`)
    const texts = [`There is no default profile now. ${UNTIL_STOP}`]
    // The word always belongs to the command.
    const namesake = this.#find('none')
    if (namesake) texts.push(`To choose the profile with the name none, type \`default ${namesake.id}\`.`)
    this.#printBehind(texts.join(' '))
  }

  #onCaptures(rest: string): void {
    const typed = rest === 'default' ? { path: defaultCaptureDir() } : typedFolder(rest)
    if ('fault' in typed) return this.#print(FOLDER_FAULTS[typed.fault])
    void this.#setCaptureDir(typed.path, ++this.#captureLines)
  }

  async #setCaptureDir(folder: string, line: number): Promise<void> {
    const replaced = `A later \`captures\` line has replaced this one: ${visible(folder)}`
    if (!this.#checks.has(folder) && this.#checks.size >= MOST_CHECKS) {
      this.#print(CHECKS_FULL)
      await Promise.race(this.#checks.values())
      // A check that began now would make its folder for nobody.
      if (this.#runner.stopping) return
      // Only the last line goes on from here, so it finds a free place.
      if (line !== this.#captureLines) return this.#printBehind(replaced)
    }
    const found = await this.#check(folder)
    if (this.#runner.stopping) return
    if (line !== this.#captureLines) return this.#printBehind(replaced)
    if (found === 'inside') return this.#printBehind('This folder lies inside the data folder, which holds your logins. Type `captures` with another one.')
    if (found === 'closed') return this.#printBehind("Tabganger can't write to this folder. Type `captures` with another one.")
    const result = await this.#update({ captureDir: folder })
    if (!result) return
    if ((result.replaced as string[] | undefined)?.includes('captureDir')) return this.#printBehind(replaced)
    this.#captureDir = folder
    // In one piece, like the paths at the start.
    this.#printBehind(`Screenshot folder: ${visible(folder)}`)
    this.#printBehind(`${found === 'made' ? 'The folder was not there and was made. ' : ''}${UNTIL_STOP}`)
  }

  /** Joins the check of this folder when one is under way. */
  #check(folder: string): Promise<FolderCheck> {
    const running = this.#checks.get(folder)
    if (running) return running
    const check = tryCaptureFolder(folder, this.#config.dataDir).finally(() => this.#checks.delete(folder))
    this.#checks.set(folder, check)
    this.#runner.watch(check)
    return check
  }

  #onPort(rest: string): void {
    const port = Number(rest)
    if (!/^\d+$/.test(rest) || port < 1 || port > 65535) {
      return this.#print('Type `port` with a whole number from 1 to 65535, for example `port 7718`.')
    }
    void this.#setPort(port)
  }

  async #setPort(wanted: number): Promise<void> {
    if (!(await this.#update({ port: wanted }))) return
    const port = this.#state?.api.port ?? wanted
    const isSame = port === this.#port
    this.#port = port
    if (isSame) return this.#printBehind(`The API is already at ${addressOf(port)}.`)
    this.#printBehind(`The API is now at ${addressOf(port)}.`)
    this.#printBehind(
      `${UNTIL_STOP} Use \`--port\` to start with this port. Agents need the new address: \`TABGANGER_URL=http://127.0.0.1:${port}\`. The old port is free now, so an agent that still calls it can give its token to another program.`,
    )
  }

  #onToken(rest: string): void {
    if (rest === 'show') return this.#showToken()
    if (rest !== 'new') return this.#print('Type `token show` or `token new`.')
    const text = [
      'This makes a new token. Calls that run now end.',
      'An agent that reads the token file gets the new token at its next call.',
      'An agent that was given the token itself stops working.',
      'One in a container stops working until the container is started again.',
      'Type `token new` again to do it. Any other line leaves the token as it is.',
    ]
    this.#confirm(text.join('\n'), {
      // Not a word such as yes, which the text of an agent can ask for.
      confirms: (line) => /^token\s+new$/.test(line),
      run: () => this.#runner.track(this.#newToken()),
      kept: NO_TOKEN_CHANGE,
    })
  }

  async #newToken(): Promise<void> {
    const { tokenFile } = this.#config
    const [old, token] = [this.#token, randomToken()]
    // The file first. An engine with a token that no file holds would lock every agent out.
    try {
      replaceToken(tokenFile, token)
    } catch {
      return this.#print(`The token file could not be replaced. ${NO_TOKEN_CHANGE} Check that you can write to its folder and that the disk is not full.`)
    }
    if (await this.#update({ token })) {
      this.#token = token
      return this.#printBehind(`There is a new token. Token file: ${visible(tokenFile)}`)
    }
    try {
      replaceToken(tokenFile, old)
      this.#printBehind(`${NO_TOKEN_CHANGE} The token file holds it again.`)
    } catch {
      this.#printBehind('The token file holds a new token that this engine does not take. The next start uses it.')
    }
  }

  #showToken(): void {
    this.#print(visible(this.#token))
    this.#print('The token stays in this window until you clear the window.')
    if (heldToken(this.#config.tokenFile) !== this.#token) {
      this.#print("The token file does not hold this token, so an agent that reads the file can't get in. Type `token new` to make one for both.")
    }
  }

  #onBrowserLine(rest: string): void {
    if (rest !== 'install') return this.#print('Type `browser install` to try the download of the browser again.')
    const { status, progress } = this.#state?.browser ?? {}
    if (status === 'ready') return this.#print('The browser is there already.')
    if (status === 'installing') return this.#print(`The download runs already (${Math.floor((progress ?? 0) * 100)} percent).`)
    this.#download()
  }

  async #printLog(): Promise<void> {
    const { activityFile } = dataPaths(this.#config.dataDir)
    const lines = await lastLines(activityFile, LOG_LINES).catch(() => null)
    const texts = [`Activity log: ${visible(activityFile)}`]
    if (lines === null) texts.push("It can't be read. Its place must hold a regular file that you can read.")
    else if (lines.length === 0) texts.push('Nothing was written into it yet.')
    else texts.push(...lines.flatMap((line) => quoted(line, this.#width)))
    this.#printBehind(texts.join('\n'))
  }

  #printStatus(): void {
    if (!this.#state) return
    this.#print(`Tabganger ${this.#state.engine.version}`)
    this.#print(`API: ${addressOf(this.#state.api.port)}`)
    this.#print(this.#browserText())
    this.#printProfiles()
    const chosen = this.#defaultId === null ? undefined : this.#find(this.#defaultId)
    this.#print(chosen ? this.#text`Default profile: ${chosen.name}` : 'Default profile: none')
    this.#print(`Screenshot folder: ${visible(this.#captureDir)}`)
    if (this.#questions.size === 0) return this.#print('No question is open.')
    for (const question of this.#questions.values()) {
      if (question === this.#onScreen?.question) {
        this.#print(`Question ${question.number} is on the screen. Type \`show ${question.number}\` to print it again.`)
      } else {
        this.#print(waitingLine(question, this.#width))
      }
    }
  }

  #printProfiles(): void {
    const { profiles = [] } = this.#state ?? {}
    this.#print(profiles.length === 0 ? 'There is no profile yet. Type `profile create` and a name.' : 'Profiles:')
    for (const { name, status, askBeforeSubmit, headless, browser } of profiles) {
      const asks = askBeforeSubmit ? 'asks before a form or a post is sent' : 'does not ask before a form or a post is sent'
      this.#print(sentence(this.#width, ['- ', `: ${status}, ${asks}${browser === 'chrome' ? ', in Google Chrome' : ''}${headless ? ', runs without a window' : ''}`], name))
    }
  }

  #browserText(): string {
    switch (this.#state?.browser.status) {
      case 'ready':
        return 'The browser is ready.'
      case 'installing':
        return `The browser is being downloaded (${Math.floor((this.#state.browser.progress ?? 0) * 100)} percent). Try again when it is ready.`
      case 'failed':
        return DOWNLOAD_FAILED
      default:
        return 'The browser is missing.'
    }
  }

  /** Sends a command to the engine. Never rejects. */
  #ask(order: Order): Promise<ReplyMessage> {
    const id = String(++this.#lastId)
    return new Promise((resolve) => {
      this.#replies.set(id, resolve)
      // The engine answers every command once it has started.
      const work = this.#runner.engine?.handle({ ...order, id })
      if (work) this.#runner.track(work)
    })
  }

  // Output

  get #width(): number {
    return Math.min(process.stdout.columns || UNKNOWN_COLUMNS, MOST_COLUMNS)
  }

  /** Text from anywhere else than this program has to pass `visible` or `#text` before. */
  #print(text: string): void {
    process.stdout.write(`${text}\n`)
  }

  /** A sentence with texts from somewhere else in it. */
  #text(words: TemplateStringsArray, ...texts: string[]): string {
    return sentence(this.#width, words, ...texts)
  }

  /**
   * A sentence with a command for a profile. A name that needs a line of its own would tear the command apart,
   * so the sentence says then that the name comes after it.
   */
  #withCommand(before: string, command: string, name: string, after: string): string {
    const whole = sentence(this.#width, [`${before} \`${command} `, `\` ${after}`], name)
    return whole.includes('\n') ? `${before} \`${command}\` and its name ${after}` : whole
  }
}

/** The first word of a line and what comes after it. */
function wordsOf(line: string): { command: string; rest: string } {
  const [, command = '', rest = ''] = /^(\S*)\s*(.*)$/su.exec(line.trim()) ?? []
  return { command, rest }
}

function addressOf(port: number): string {
  return `http://127.0.0.1:${port}/v1`
}

/** Makes the folder when it is missing and tries a write, except inside the data folder. */
async function tryCaptureFolder(folder: string, dataDir: string): Promise<FolderCheck> {
  try {
    if (await isInside(folder, dataDir)) return 'inside'
    const isThere = await access(folder).then(
      () => true,
      () => false,
    )
    await captureFolder(folder, dataDir)
    return isThere ? 'there' : 'made'
  } catch {
    // Its text speaks to an agent.
    return 'closed'
  }
}

/** Whether a folder above it is a project. The folder exists. */
function isInProject(dataDir: string): boolean {
  const folder = realpathSync(dataDir)
  const parent = dirname(folder)
  return parent !== folder && (existsSync(join(parent, '.git')) || isInProject(parent))
}
