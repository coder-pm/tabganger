import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Action } from '../actions.ts'
import { checkActions } from '../actions.ts'
import type { Capture, CaptureOptions } from '../capture.ts'
import { unlessAborted } from '../jobs.ts'
import type { LinkForm } from '../content.ts'
import type { FormCall } from '../form.ts'
import { checkForm } from '../form.ts'
import type { Limits } from '../limits.ts'
import type { AttentionEntry, BrowserView, ProfileView } from '../protocol.ts'
import type { CallRecord, Tabs, Times, Visit, WorkTimes } from '../tabs.ts'
import { within } from '../time.ts'
import { parseWebUrl } from '../urls.ts'
import { actionSchema } from './action-schema.ts'
import { ApiError, EndedError } from './errors.ts'
import { object } from './schema.ts'

/** How long a call that something from outside has ended may take to say by itself what it has done. */
const OWN_ERROR_MS = 1_000

/** A profile as agents see it. */
export type ApiProfile = Omit<ProfileView, 'pid'>

export interface ApiStatus {
  state: 'running'
  version: string
  browser: Pick<BrowserView, 'status' | 'progress'>
  profiles: number
  tabs: number
  attention: AttentionEntry[]
}

export interface CapturedFile extends Capture {
  /** The path of the copy in the capture folder. */
  savedAs: string | null
}

/** What the API needs from the engine. */
export interface ApiHost {
  readonly limits: Limits
  readonly tabs: Tabs
  status(): ApiStatus
  listProfiles(): ApiProfile[]
  createProfile(name: string): ApiProfile
  /** Returns the id of the profile with this id or name. */
  findProfile(idOrName: string): string
  /** Returns the id of the profile for calls that name none. */
  defaultProfile(): string
  captureTab(
    tabId: string,
    options: CaptureOptions,
    save: boolean,
    times: Times,
    caller: AbortSignal,
  ): Promise<CapturedFile>
  captureUrl(
    profileId: string,
    visit: Visit,
    options: CaptureOptions,
    save: boolean,
    caller: AbortSignal,
  ): Promise<CapturedFile>
  /** Asks the user first. */
  renameForAgent(profileId: string, name: string, caller: AbortSignal): Promise<ApiProfile>
  /** Asks the user first. */
  deleteForAgent(profileId: string, caller: AbortSignal): Promise<void>
}

interface VisitBody {
  url: string
  timeoutMs?: number
  allowLogin?: boolean
  challengeTimeoutMs?: number
}

type TimesBody = Pick<VisitBody, 'timeoutMs' | 'challengeTimeoutMs'>

type WorkTimesBody = TimesBody & { approvalTimeoutMs?: number }

interface CaptureBody {
  format: 'png' | 'pdf'
  fullPage?: boolean
  paper?: 'a4' | 'letter'
  media?: 'screen' | 'print'
  save?: boolean
  timeoutMs?: number
  challengeTimeoutMs?: number
}

interface ById {
  id: string
}

export function addRoutes(api: FastifyInstance, host: ApiHost): void {
  const { limits, tabs } = host
  const name = object({ name: { type: 'string' } }, ['name'])
  // A DELETE needs no body. One with fields in it is a mistake the caller should hear about.
  const nothing = { ...object({}, []), nullable: true }
  const timeoutMs = { type: 'integer', minimum: 1, maximum: limits.maxJobMs }
  const challengeTimeoutMs = { type: 'integer', minimum: 0, maximum: limits.maxChallengeMs }
  const approvalTimeoutMs = { type: 'integer', minimum: 1_000, maximum: limits.maxApprovalMs }
  const visitFields = {
    url: { type: 'string' },
    timeoutMs,
    allowLogin: { type: 'boolean' },
    challengeTimeoutMs,
  }
  const captureFields = {
    format: { enum: ['png', 'pdf'] },
    fullPage: { type: 'boolean' },
    paper: { enum: ['a4', 'letter'] },
    media: { enum: ['screen', 'print'] },
    save: { type: 'boolean' },
    timeoutMs,
    challengeTimeoutMs,
  }
  const visit = object(visitFields, ['url'])
  const capture = object(captureFields, ['format'])
  const actions = object(
    { actions: { type: 'array', minItems: 1, maxItems: limits.actionsPerCall, items: actionSchema(limits) }, timeoutMs, challengeTimeoutMs, approvalTimeoutMs },
    ['actions'],
  )
  const text = { type: 'string' }
  const element = { ref: text, selector: text }
  const form = object(
    {
      fields: {
        type: 'array',
        minItems: 1,
        maxItems: limits.fieldsPerForm,
        items: object({ ...element, value: { type: ['string', 'boolean'] } }, ['value']),
      },
      submit: { ...object(element, []), type: ['boolean', 'object'] },
      timeoutMs,
      challengeTimeoutMs,
      approvalTimeoutMs,
    },
    ['fields'],
  )
  const captureUrl = object({ ...visitFields, ...captureFields, profile: { type: 'string' } }, ['url', 'format'])
  const toTimes = ({ timeoutMs, challengeTimeoutMs }: TimesBody, defaultMs: number): Times => ({
    timeoutMs: timeoutMs ?? defaultMs,
    challengeMs: challengeTimeoutMs ?? limits.challengeMs,
  })
  const toWorkTimes = ({ approvalTimeoutMs, ...times }: WorkTimesBody): WorkTimes => ({ ...toTimes(times, limits.actionMs), approvalMs: approvalTimeoutMs })
  const toVisit = ({ url, allowLogin, ...times }: VisitBody, defaultMs = limits.navigationMs): Visit => ({
    url: parseWebUrl(url),
    allowLogin: allowLogin ?? false,
    ...toTimes(times, defaultMs),
  })
  /** The values of a query are texts. */
  const toChallengeMs = (value: string | undefined): number => {
    if (value === undefined) return limits.challengeMs
    if (/^\d+$/.test(value) && Number(value) <= limits.maxChallengeMs) return Number(value)
    throw new ApiError(
      'bad_request',
      `The value of "challengeTimeoutMs" must be a whole number from 0 to ${limits.maxChallengeMs}. Correct it and try again.`,
    )
  }

  api.get('/status', () => host.status())

  api.get('/profiles', () => ({ profiles: host.listProfiles() }))

  api.post<{ Body: { name: string } }>('/profiles', { schema: { body: name } }, ({ body }, reply) => {
    void reply.code(201)
    return { profile: host.createProfile(body.name) }
  })

  api.patch<{ Params: ById; Body: { name: string } }>(
    '/profiles/:id',
    { schema: { body: name } },
    async (request) => ({
      profile: await answer(request, host.renameForAgent(host.findProfile(request.params.id), request.body.name, request.caller)),
    }),
  )

  api.delete<{ Params: ById }>('/profiles/:id', { schema: { body: nothing } }, async (request, reply) => {
    await answer(request, host.deleteForAgent(host.findProfile(request.params.id), request.caller))
    return reply.code(204).send()
  })

  api.get<{ Params: ById }>('/profiles/:id/tabs', async (request) => ({
    tabs: await answer(request, tabs.list(host.findProfile(request.params.id))),
  }))

  api.post<{ Params: ById; Body: VisitBody }>(
    '/profiles/:id/tabs',
    { schema: { body: visit } },
    async (request, reply) => {
      const profileId = host.findProfile(request.params.id)
      const tab = await answer(request, tabs.open(profileId, toVisit(request.body), request.caller))
      return reply.code(201).send({ tab })
    },
  )

  api.delete<{ Params: ById }>('/tabs/:id', { schema: { body: nothing } }, async (request, reply) => {
    await answer(request, tabs.close(request.params.id))
    return reply.code(204).send()
  })

  api.post<{ Params: ById; Body: VisitBody }>(
    '/tabs/:id/navigate',
    { schema: { body: visit } },
    async (request) => ({
      tab: await answer(request, tabs.navigate(request.params.id, toVisit(request.body), request.caller)),
    }),
  )

  api.get<{ Params: ById; Querystring: { challengeTimeoutMs?: string; links?: LinkForm } }>(
    '/tabs/:id/content',
    { schema: { querystring: object({ challengeTimeoutMs: { type: 'string' }, links: { enum: ['relative', 'full'] } }, []) } },
    (request) => {
      const { challengeTimeoutMs, links = 'relative' } = request.query
      return answer(request, tabs.content(request.params.id, toChallengeMs(challengeTimeoutMs), links, request.caller))
    },
  )

  api.post<{ Params: ById; Body: { actions: Action[] } & WorkTimesBody }>(
    '/tabs/:id/actions',
    { schema: { body: actions } },
    (request) => {
      const { actions, ...times } = request.body
      checkActions(actions)
      return answerSending(request, (record) => tabs.act(request.params.id, actions, toWorkTimes(times), request.caller, record))
    },
  )

  api.post<{ Params: ById; Body: Omit<FormCall, 'submit'> & Partial<FormCall> & WorkTimesBody }>(
    '/tabs/:id/form',
    { schema: { body: form } },
    (request) => {
      const { fields, submit = false, ...times } = request.body
      checkForm({ fields, submit })
      return answerSending(request, (record) => tabs.form(request.params.id, { fields, submit }, toWorkTimes(times), request.caller, record))
    },
  )

  api.post<{ Params: ById; Body: CaptureBody }>(
    '/tabs/:id/capture',
    { schema: { body: capture } },
    ({ params, body, caller }, reply) => {
      const { save = false } = body
      return sendFile(caller, reply, host.captureTab(params.id, toCapture(body), save, toTimes(body, limits.captureMs), caller))
    },
  )

  api.post<{ Body: CaptureBody & VisitBody & { profile?: string } }>(
    '/capture',
    { schema: { body: captureUrl } },
    ({ body, caller }, reply) => {
      const options = toCapture(body)
      const target = toVisit(body, limits.captureMs)
      const profileId = body.profile === undefined ? host.defaultProfile() : host.findProfile(body.profile)
      return sendFile(caller, reply, host.captureUrl(profileId, target, options, body.save ?? false, caller))
    },
  )
}

function toCapture({ format, fullPage, paper, media }: CaptureBody): CaptureOptions {
  if (format === 'png') {
    if (paper !== undefined || media !== undefined) {
      throw new ApiError('bad_request', 'The fields "paper" and "media" are only for the format "pdf". Remove them and try again.')
    }
    return { format, fullPage: fullPage ?? true }
  }
  if (fullPage !== undefined) {
    throw new ApiError('bad_request', 'The field "fullPage" is only for the format "png". Remove it and try again.')
  }
  return { format, paper: paper ?? 'a4', media: media ?? 'screen' }
}

async function sendFile(caller: AbortSignal, reply: FastifyReply, work: Promise<CapturedFile>): Promise<FastifyReply> {
  let captured: CapturedFile
  try {
    captured = await unlessAborted(work, caller)
  } catch (error) {
    // The file may still come. Nobody waits for it any more.
    work.then(({ file }) => file.close()).catch(() => {})
    throw error
  }
  const { file, format, size, truncated, savedAs } = captured
  void reply.headers({
    'content-type': format === 'png' ? 'image/png' : 'application/pdf',
    'content-length': size,
    ...(truncated ? { 'x-tabganger-truncated': 'true' } : {}),
    ...(savedAs === null ? {} : { 'x-tabganger-file': encodeURI(savedAs) }),
  })
  // The end of the stream closes the file, also when the client goes away in the middle.
  return reply.send(file.createReadStream({ start: 0 }))
}

/** Stops waiting for the work when the call has ended, for example because the engine stops. */
function answer<T>(request: FastifyRequest, work: Promise<T>): Promise<T> {
  return unlessAborted(work, request.caller)
}

/**
 * The same for a call that can send data. Its own error knows whether it has and what the page did, so
 * there is a moment for that one to come.
 */
async function answerSending<T>({ caller }: FastifyRequest, start: (record: CallRecord) => Promise<T>): Promise<T> {
  const record: CallRecord = { sentForm: () => false, mayHaveSent: () => false, happened: () => undefined }
  const work = start(record)
  try {
    return await unlessAborted(work, caller)
  } catch (error) {
    if (!caller.aborted || error !== caller.reason || !(error instanceof EndedError) || error.reason === 'client_gone') throw error
    await within(work, OWN_ERROR_MS)
    const known = record.sentForm() ? error.afterSubmit() : record.mayHaveSent() ? error.afterMaybeSending() : error
    const happened = record.happened()
    throw happened ? known.with({ happened }) : known
  }
}
