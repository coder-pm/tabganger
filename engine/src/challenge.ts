import type { Frame, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { askPage } from './ask-page.ts'
import { settled } from './frame-moves.ts'
import { within } from './time.ts'
import { siteOf } from './urls.ts'

/** A page that has not answered by then counts as one that does not answer. */
const LOOK_LIMIT_MS = 1_000
/** The same for a frame that holds the box of Cloudflare. The rest of the look has to fit in too. */
const HOLDER_LIMIT_MS = 500
/** Text of a page that has little else than the challenge, in characters. */
const SHORT_PAGE = 600
/** The least width and height of a frame that asks the user for something, in CSS pixels. */
const LARGE_FRAME = 100
const MAX_ADDRESS = 2_000

export const CHALLENGE_KINDS = ['cloudflare', 'recaptcha', 'hcaptcha', 'datadome', 'perimeterx', 'google_sorry', 'blocked', 'generic'] as const

export type ChallengeKind = (typeof CHALLENGE_KINDS)[number]

const TITLES = ['just a moment…', 'just a moment...']
const CLOUDFLARE_IDS = ['challenge-form', 'cf-challenge-running', 'challenge-error-text']
const PERIMETERX_ID = 'px-captcha'
/** In lower case. */
const BLOCKED = ['blocked by network security']
const GENERIC = ['verify you are human', 'verify that you are human', 'are you a robot']
/** The field in which the box of Cloudflare puts its answer. */
const TURNSTILE_FIELD = 'cf-turnstile-response'

type Service = 'cloudflare' | 'recaptcha' | 'hcaptcha' | 'datadome'

/**
 * The service that an address belongs to and whether its host is one of Google. Also runs in the page as a part
 * of the early guard, so it uses nothing from outside of its body.
 */
export function addressFacts(address: string): { service: Service | null; isGoogle: boolean } {
  const url = URL.parse(address)
  if (url === null) return { service: null, isGoogle: false }
  const { hostname, pathname } = url
  const isIn = (domain: string): boolean => hostname === domain || hostname.endsWith(`.${domain}`)
  const isGoogle = /^((www|ipv4|ipv6)\.)?google\.(com|cat|[a-z]{2}|com?\.[a-z]{2})$/.test(hostname)
  const find = (): Service | null => {
    if (hostname === 'challenges.cloudflare.com') return 'cloudflare'
    if ((isGoogle || isIn('recaptcha.net')) && pathname.startsWith('/recaptcha/')) return 'recaptcha'
    if (isIn('hcaptcha.com')) return 'hcaptcha'
    return isIn('captcha-delivery.com') ? 'datadome' : null
  }
  return { service: find(), isGoogle }
}

/** The addresses of the frames in which the services show something. */
const FRAMES = {
  cloudflare: ({ href }: URL) => addressFacts(href).service === 'cloudflare',
  // The badge and the check box are other frames of the same service.
  recaptcha: ({ pathname }: URL) => pathname.includes('/recaptcha/') && pathname.includes('/bframe'),
  hcaptcha: ({ href }: URL) => addressFacts(href).service === 'hcaptcha' && href.includes('frame=challenge'),
  datadome: ({ href }: URL) => addressFacts(href).service === 'datadome',
}

const SERVICE_NAMES: Record<Service, string> = { cloudflare: 'Cloudflare', recaptcha: 'reCAPTCHA', hcaptcha: 'hCaptcha', datadome: 'DataDome' }

/** The service that a frame inside of a page belongs to when it is at this address. */
function serviceOf(frame: Frame, address = frame.url()): Service | null {
  return frame.parentFrame() === null ? null : addressFacts(address).service
}

/** Whether a frame inside of a page belongs to one of the services. Its forms are no business of the engine. */
export function isServiceFrame(frame: Frame): boolean {
  return serviceOf(frame) !== null
}

/** The service that the frame or one around it belongs to. */
export function serviceAround(frame: Frame, address = frame.url()): Service | null {
  const service = serviceOf(frame, address)
  if (service) return service
  const around = frame.parentFrame()
  return around && serviceAround(around)
}

/** Whether the frame is a part of a service when it is at this address. A frame inside of one of a service is. */
export function isOfService(frame: Frame, address = frame.url()): boolean {
  return serviceAround(frame, address) !== null
}

/**
 * Whether the engine puts nothing into the frame and asks nothing about its forms, because the service made it.
 * The page around can send a frame inside of one of a service to a page of its own. Such a frame counts as any
 * other here, so only one of these belongs to the service: one at an address of a service, one of the same site as
 * the frame of the service around it and one without an address of its own in either of them.
 */
export function isPartOfService(frame: Frame): boolean {
  if (isServiceFrame(frame)) return true
  const around = frame.parentFrame()
  if (!around) return false
  const site = siteOf(frame.url())
  return site === null ? isPartOfService(around) : site === siteOfServiceAround(around)
}

/** Null when no frame around is one of a service. */
function siteOfServiceAround(frame: Frame): string | null {
  if (isServiceFrame(frame)) return siteOf(frame.url())
  const around = frame.parentFrame()
  return around && siteOfServiceAround(around)
}

/** Fails when the frame is a part of a service. No click and no key may go there. */
export function mustNotBeService(frame: Frame, hasWindow: boolean): void {
  const service = serviceAround(frame)
  if (!service) return
  if (!hasWindow) {
    throw new ApiError(
      'challenge_required',
      `This part of the page is a check of ${SERVICE_NAMES[service]} that only the user can do and this profile runs without a window. Ask the user to open the profile in a window and to leave it open while you work on this page. Then open the page again. The tab is closed when the window opens.`,
      { headless: true },
    )
  }
  throw new ApiError(
    'challenge_required',
    `This part of the page is a check of ${SERVICE_NAMES[service]} that only the user can do. Ask the user to do it in the browser window, then read the content again.`,
  )
}

/** Whether the challenge takes the place of the page. The others lie over an ordinary page. */
export function takesWholePage(kind: ChallengeKind): boolean {
  return kind !== 'recaptcha' && kind !== 'hcaptcha'
}

interface FrameFacts {
  src: string
  width: number
  height: number
  isVisible: boolean
  /** For the box of Cloudflare in a frame of the page: that frame has fields that can be seen or the answer of the box. */
  isInUse?: boolean
}

/** What the signs of a challenge are looked for in. */
export interface ChallengeFacts {
  url: string
  title: string
  /** The number of characters that can be seen. */
  textLength: number
  /** The known phrases that the text has. */
  phrases: string[]
  scripts: string[]
  /** The known elements that the page has. */
  elements: Array<{ id: string; isVisible: boolean }>
  /** The frames whose address is one of the known ones. */
  frames: FrameFacts[]
  /** The number of fields that can be seen in the page itself, without its frames. */
  fields: number
  /** The box of Cloudflare has its answer. What the answer is stays in the page. */
  isTurnstileSolved: boolean
}

/** The part of an element in the page that `placeOf` uses. */
interface PageNode {
  getBoundingClientRect(): { width: number; height: number }
  getClientRects(): { length: number }
  checkVisibility(options: { visibilityProperty: boolean }): boolean
}

/** In the page. The element can be a form, whose fields take the place of its own functions. */
declare const Element: { prototype: PageNode }

/** Runs in the page. */
function placeOf(element: PageNode): Omit<FrameFacts, 'src'> {
  const { width, height } = Element.prototype.getBoundingClientRect.call(element)
  const isVisible = width > 0 && height > 0 && Element.prototype.getClientRects.call(element).length > 0 && Element.prototype.checkVisibility.call(element, { visibilityProperty: true })
  return { width, height, isVisible }
}

/** In a page or a frame: how many fields can be seen and whether the box of Cloudflare has its answer. */
const FORM_FACTS = `
  const placeOf = ${String(placeOf)}
  const all = (tree, selector) => [...(tree === document ? Document : DocumentFragment).prototype.querySelectorAll.call(tree, selector)]
  // The document and every open shadow root in it.
  const trees = [document]
  for (const tree of trees) for (const element of all(tree, '*')) {
    const root = Reflect.get(Element.prototype, 'shadowRoot', element)
    if (root) trees.push(root)
  }
  const inTrees = (selector) => trees.flatMap((tree) => all(tree, selector)).filter((element) => element instanceof HTMLElement)
  const noFields = ['hidden', 'submit', 'button', 'reset', 'image']
  const isField = (element) =>
    element instanceof HTMLInputElement
      ? !noFields.includes(element.type)
      : element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement || Reflect.get(HTMLElement.prototype, 'isContentEditable', element)
  const fields = inTrees('input, textarea, select, [contenteditable]').filter((element) => isField(element) && placeOf(element).isVisible).length
  const isTurnstileSolved = inTrees('input[name="${TURNSTILE_FIELD}"]').some((input) => input.value !== '')
`

const IS_IN_USE = `(() => {
  ${FORM_FACTS}
  return fields > 0 || isTurnstileSolved
})()`

const PAGE_FACTS = `(() => {
  ${FORM_FACTS}
  // Read like everything on a document, so that no element with such a name can take the place of one.
  const [title, body, scripts] = ['title', 'body', 'scripts'].map((name) => Reflect.get(Document.prototype, name, document))
  const text = String(body?.innerText ?? '').replace(/\\s+/g, ' ').trim()
  const lower = text.toLowerCase()
  return {
    title,
    textLength: text.length,
    phrases: ${JSON.stringify([...BLOCKED, ...GENERIC])}.filter((phrase) => lower.includes(phrase)),
    scripts: [...scripts].map(({ src }) => String(src).slice(0, ${MAX_ADDRESS})).filter((src) => src !== ''),
    elements: ${JSON.stringify([...CLOUDFLARE_IDS, PERIMETERX_ID])}.flatMap((id) => {
      const element = Document.prototype.getElementById.call(document, id)
      return element ? [{ id, isVisible: placeOf(element).isVisible }] : []
    }),
    fields,
    isTurnstileSolved,
  }
})()`

/** Reads the page without changing it. */
export async function challengeFacts(page: Page): Promise<ChallengeFacts> {
  const url = page.url()
  const known = page.frames().filter((frame) => {
    const address = URL.parse(frame.url())
    return frame !== page.mainFrame() && address !== null && Object.values(FRAMES).some((isOne) => isOne(address))
  })
  const [facts, ...frames] = await Promise.all([askPage<Omit<ChallengeFacts, 'url' | 'frames'>>(page, PAGE_FACTS), ...known.map(frameFacts)])
  return { url, ...facts, frames: frames.filter((frame) => frame !== null) }
}

/** The size and whether it can be seen, for which the frames around it count too. Null when it is gone. */
async function frameFacts(frame: Frame): Promise<FrameFacts | null> {
  try {
    const own = await placeOfFrame(frame)
    let { isVisible } = own
    for (let outer = frame.parentFrame(); isVisible && outer?.parentFrame(); outer = outer.parentFrame()) {
      isVisible = (await placeOfFrame(outer)).isVisible
    }
    const holder = frame.parentFrame()
    const isInFrame = serviceOf(frame) === 'cloudflare' && holder !== null && holder.parentFrame() !== null
    return { src: frame.url(), ...own, isVisible, ...(isInFrame ? { isInUse: await isInUse(holder) } : {}) }
  } catch {
    return null
  }
}

/** A frame that does not answer counts as one that is not in use. */
async function isInUse(holder: Frame): Promise<boolean> {
  let isIt = false
  const asking = settled(holder, isOfService)
    .then(() => holder.evaluate<boolean>(IS_IN_USE))
    .then((answer) => {
      isIt = answer
    })
  await within(asking, HOLDER_LIMIT_MS).catch(() => {})
  return isIt
}

async function placeOfFrame(frame: Frame): Promise<Omit<FrameFacts, 'src'>> {
  const element = await frame.frameElement()
  try {
    return await element.evaluate(placeOf)
  } finally {
    await element.dispose()
  }
}

/**
 * The challenge that a page shows, or null. A rule of thumb: this file has every sign the engine knows.
 * The order of the checks is the order of the kinds.
 */
export function kindOf({ url, title, textLength, phrases, scripts, elements, frames, fields, isTurnstileSolved }: ChallengeFacts): ChallengeKind | null {
  const isShort = textLength < SHORT_PAGE
  /** Someone who has to log in or sign up there sees fields. */
  const isBare = isShort && fields === 0
  const framesOf = (kind: keyof typeof FRAMES, least = 0): FrameFacts[] =>
    frames.filter(({ src, width, height, isVisible }) => {
      const address = URL.parse(src)
      return isVisible && width >= least && height >= least && address !== null && FRAMES[kind](address)
    })
  const hasFrame = (kind: keyof typeof FRAMES, least = 0): boolean => framesOf(kind, least).length > 0
  const hasElement = (ids: string[]): boolean => elements.some(({ id, isVisible }) => isVisible && ids.includes(id))
  const says = (known: string[]): boolean => isBare && known.some((phrase) => phrases.includes(phrase))
  if (
    // Without the second part it is the script that Cloudflare puts on ordinary pages.
    scripts.some((src) => src.includes('/cdn-cgi/challenge-platform/') && src.includes('/orchestrate/')) ||
    // An ordinary page can have such a title or such an id too.
    (isShort && (TITLES.includes(title.trim().toLowerCase()) || hasElement(CLOUDFLARE_IDS))) ||
    // The box is also a part of ordinary forms and stays there once it is solved. Its form can be in a frame.
    (isBare && framesOf('cloudflare').some(({ isInUse = isTurnstileSolved }) => !isInUse))
  ) {
    return 'cloudflare'
  }
  if (hasFrame('recaptcha', LARGE_FRAME)) return 'recaptcha'
  if (hasFrame('hcaptcha', LARGE_FRAME)) return 'hcaptcha'
  if (hasFrame('datadome')) return 'datadome'
  if (hasElement([PERIMETERX_ID])) return 'perimeterx'
  const address = URL.parse(url)
  if (address && addressFacts(url).isGoogle && address.pathname.startsWith('/sorry/')) return 'google_sorry'
  if (says(BLOCKED)) return 'blocked'
  return says(GENERIC) ? 'generic' : null
}

/** The challenge that the page shows now, null for none and undefined when the page does not answer. */
export async function lookForChallenge(page: Page): Promise<ChallengeKind | null | undefined> {
  let kind: ChallengeKind | null | undefined
  const looking = challengeFacts(page).then((facts) => {
    kind = kindOf(facts)
  })
  await within(looking, LOOK_LIMIT_MS).catch(() => {})
  return kind
}
