import * as z from 'zod'
import type { Action } from './action-schema.ts'
import type { ToolName } from './failures.ts'
import { failed, FAILURE, noAnswer, NOT_TABGANGER, PENDING, ToolError } from './failures.ts'
import type { Call } from './http.ts'
import { call } from './http.ts'
import type { Visible } from './page-text.ts'
import { pageParts, placeLines, result, textLines } from './page-text.ts'
import type { Connection } from './settings.ts'
import { findEngine, SettingsError } from './settings.ts'

/** The most that the engine takes. A list of actions that runs out of time loses its tab. */
const ACT_MS = 300_000
const MINUTE = 60_000

const PLACE = { url: z.string(), title: z.string() }
const TAB = z.object({ id: z.string(), ...PLACE, status: z.number().nullable() })
const PROFILES = z.object({ profiles: z.array(z.object({ name: z.string(), status: z.string(), askBeforeSubmit: z.boolean() })) })
const OPENED = z.object({ tab: TAB })
const CONTENT = z.object({ ...PLACE, snapshot: z.string() })
const RESULT = z.object({
  submitted: z.boolean().optional(),
  differs: z.string().optional(),
  dialogs: z.array(z.object({ type: z.string(), message: z.string() })).default([]),
  downloads: z.array(z.string()).default([]),
  openedTabs: z.array(TAB).default([]),
})
const ACTED = z.object({ ...PLACE, results: z.array(RESULT) })
const BROWSER = z.object({ browser: z.object({ status: z.string(), progress: z.number().nullable() }) })

/** What the server keeps of a read. It has no parts until the answer is there. */
interface Kept {
  time: string
  parts: string[]
}

/** The five tools. Each returns the text for the agent or fails with a ToolError. */
export class Tools {
  readonly #visible: Visible
  readonly #questionMinutes: number | null
  /** The last read of each tab. */
  readonly #reads = new Map<string, Kept>()
  /** The tab of each `act` that is not over. */
  readonly #acting: string[] = []

  /** Without minutes the engine's own time for each question counts. */
  constructor(visible: Visible, questionMinutes: number | null) {
    this.#visible = visible
    this.#questionMinutes = questionMinutes
  }

  async profiles(signal: AbortSignal): Promise<string> {
    const { profiles } = await this.#ask('profiles', PROFILES, { method: 'GET', path: '/v1/profiles', signal })
    if (profiles.length === 0) return 'There is no profile yet. Tell the user to type `profile create <name>` at the terminal of Tabganger.'
    return profiles
      .map(({ name, status, askBeforeSubmit }) => `- ${this.#visible(JSON.stringify(name))}: ${this.#visible(status)}, ${askBeforeSubmit ? 'asks' : 'does not ask'} before a form is sent`)
      .join('\n')
  }

  async open({ url, profile, tab }: { url: string; profile?: string | undefined; tab?: string | undefined }, signal: AbortSignal): Promise<string> {
    let path: string
    if (tab !== undefined && profile === undefined) {
      this.#reads.delete(tab)
      path = `/v1/tabs/${segment(tab)}/navigate`
    } else if (profile !== undefined && tab === undefined) {
      path = `/v1/profiles/${segment(profile)}/tabs`
    } else {
      throw new ToolError('Send either `profile` for a new tab or `tab` for one that is open.')
    }
    const { tab: opened } = await this.#ask('open', OPENED, { method: 'POST', path, body: { url }, signal }, tab)
    const status = opened.status === null ? 'It has no HTTP status.' : `The HTTP status is ${opened.status}.`
    return result([`Tab ${this.#visible(opened.id)} is open. ${status} Read it with read.`], placeLines(opened, this.#visible))
  }

  async read({ tab, part = 1 }: { tab: string; part?: number | undefined }, signal: AbortSignal): Promise<string> {
    if (part === 1) {
      // An action or another page in the tab removes it from the map, so a late answer is not kept.
      const kept: Kept = { time: '', parts: [] }
      this.#reads.set(tab, kept)
      const content = await this.#ask('read', CONTENT, { method: 'GET', path: `/v1/tabs/${segment(tab)}/content?links=full`, signal }, tab)
      kept.time = new Date().toISOString()
      kept.parts = pageParts(content, this.#visible)
      return this.#part(tab, kept, 1)
    }
    const kept = this.#reads.get(tab)
    if (!kept || kept.parts.length === 0) throw new ToolError('The page may have changed. Read the tab again without `part`.')
    return this.#part(tab, kept, part)
  }

  #part(tab: string, { time, parts }: Kept, part: number): string {
    const text = parts[part - 1]
    if (text === undefined) throw new ToolError(`The last read of this tab has no part ${part}. The number of its last part is ${parts.length}.`)
    const next = part < parts.length ? ` Read the next part with \`part\` ${part + 1}.` : ''
    return result([`Tab ${this.#visible(tab)}, part ${part} of ${parts.length}, read at ${time} (UTC).${next}`], [text])
  }

  async act({ tab, actions }: { tab: string; actions: Action[] }, signal: AbortSignal): Promise<string> {
    this.#reads.delete(tab)
    this.#acting.push(tab)
    const approval = this.#questionMinutes === null ? {} : { approvalTimeoutMs: this.#questionMinutes * MINUTE }
    const body = { actions, timeoutMs: ACT_MS, ...approval }
    const acted = await this.#ask('act', ACTED, { method: 'POST', path: `/v1/tabs/${segment(tab)}/actions`, body, signal }, tab).finally(
      () => void this.#acting.splice(this.#acting.indexOf(tab), 1),
    )
    const visible = this.#visible
    const own = acted.results.map((one, n) => `Action ${n + 1}, ${actions[n]?.type}: ${outcome(one, visible)}.`)
    const opened = acted.results.flatMap(({ openedTabs }) => openedTabs)
    if (opened.length > 0) own.push(`Opened tabs: ${opened.map(({ id }) => visible(id)).join(', ')}`)
    return result(own, [
      ...placeLines(acted, visible),
      ...acted.results.flatMap(({ dialogs, downloads }, n) => [
        ...textLines(`Dialog of action ${n + 1}`, dialogs.map(({ message }) => message), visible),
        ...textLines(`Download of action ${n + 1}`, downloads, visible),
      ]),
      ...opened.flatMap((one) => placeLines(one, visible, ` of tab ${visible(one.id)}`)),
    ])
  }

  async close({ tab }: { tab: string }, signal: AbortSignal): Promise<string> {
    // Closing the tab would end the question that the user is reading.
    if (this.#acting.includes(tab)) throw new ToolError(PENDING)
    this.#reads.delete(tab)
    await this.#ask('close', z.undefined(), { method: 'DELETE', path: `/v1/tabs/${segment(tab)}`, signal }, tab)
    return 'Closed.'
  }

  async #ask<T>(tool: ToolName, shape: z.ZodType<T>, request: Call, tab?: string): Promise<T> {
    const connection = this.#find()
    const { isConnected, status, body } = { body: undefined, ...(await call(connection, request)) }
    if (status === null) throw noAnswer(tool, isConnected)
    const answer = shape.safeParse(body)
    // A body that is not JSON looks like none. The engine has none only with 204.
    const isWhole = status === 204 || body !== undefined
    if (status >= 200 && status < 300 && isWhole && answer.success) return answer.data
    const failure = FAILURE.safeParse(body)
    if (!failure.success) throw new ToolError(NOT_TABGANGER)
    const { error } = failure.data
    if (error.code === 'tab_not_found' && tab !== undefined) this.#reads.delete(tab)
    const browser = error.code === 'browser_missing' ? await browserText(connection, request.signal) : ''
    throw failed(tool, error, browser, this.#visible)
  }

  #find(): Connection {
    try {
      return findEngine()
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error
      throw new ToolError(`${this.#visible(error.message)} Tell the user. They can run \`tabganger doctor\` here.`)
    }
  }
}

function segment(text: string): string {
  return encodeURIComponent(text.toWellFormed())
}

function outcome({ submitted, differs, dialogs, downloads }: z.infer<typeof RESULT>, visible: Visible): string {
  const facts = [
    submitted ? 'submitted a form that the user allowed' : '',
    differs === undefined ? '' : `the field does not hold what was typed (differs: ${visible(differs)})`,
    counted(dialogs.length, 'dialog'),
    counted(downloads.length, 'download'),
  ].filter((fact) => fact !== '')
  return facts.length === 0 ? 'done' : facts.join(', ')
}

function counted(count: number, what: string): string {
  return count === 0 ? '' : `${count} ${what}${count === 1 ? '' : 's'}`
}

/** Why there is no browser. The user has to do something only when it is not on its way. */
async function browserText(connection: Connection, signal: AbortSignal | undefined): Promise<string> {
  const answer = await call(connection, { method: 'GET', path: '/v1/status', ...(signal ? { signal } : {}) })
  const known = BROWSER.safeParse(answer.status === 200 ? answer.body : undefined)
  if (known.success && known.data.browser.status === 'installing') {
    const percent = Math.floor((known.data.browser.progress ?? 0) * 100)
    return `Tabganger is fetching its browser (${percent} percent). Wait a minute and try again.`
  }
  return 'Tabganger has no browser. The download failed or did not start. Tell the user to look at the terminal of Tabganger.'
}
