import type { FastifyInstance, FastifyRequest } from 'fastify'
import { unlessAborted } from '../jobs.ts'
import type { Limits } from '../limits.ts'
import type { AttentionEntry, BrowserView, ProfileView } from '../protocol.ts'
import type { Tabs, Visit } from '../tabs.ts'
import { parseWebUrl } from '../urls.ts'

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

/** What the API needs from the engine. */
export interface ApiHost {
  readonly limits: Limits
  readonly tabs: Tabs
  status(): ApiStatus
  listProfiles(): ApiProfile[]
  createProfile(name: string): ApiProfile
  /** Returns the id of the profile with this id or name. */
  findProfile(idOrName: string): string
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

interface ById {
  id: string
}

export function addRoutes(api: FastifyInstance, host: ApiHost): void {
  const { limits, tabs } = host
  const name = object({ name: { type: 'string' } }, ['name'])
  // A DELETE needs no body. One with fields in it is a mistake the caller should hear about.
  const nothing = { ...object({}, []), nullable: true }
  const visit = object(
    {
      url: { type: 'string' },
      timeoutMs: { type: 'integer', minimum: 1, maximum: limits.maxJobMs },
      allowLogin: { type: 'boolean' },
      // Checked but without an effect until the engine can wait for the user to solve a challenge.
      challengeTimeoutMs: { type: 'integer', minimum: 0, maximum: limits.maxChallengeMs },
    },
    ['url'],
  )
  const toVisit = ({ url, timeoutMs, allowLogin }: VisitBody): Visit => ({
    url: parseWebUrl(url),
    allowLogin: allowLogin ?? false,
    timeoutMs: timeoutMs ?? limits.navigationMs,
  })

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
}

/** Stops waiting for the work when the call has ended, for example because the engine stops. */
function answer<T>(request: FastifyRequest, work: Promise<T>): Promise<T> {
  return unlessAborted(work, request.caller)
}

function object(properties: Record<string, object>, required: string[]): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties, required }
}
