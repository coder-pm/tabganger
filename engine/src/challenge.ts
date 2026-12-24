import type { Frame, Page } from 'patchright'
import { askPage } from './ask-page.ts'
import { within } from './time.ts'

/** A page that has not answered by then counts as one that does not answer. */
const LOOK_LIMIT_MS = 1_000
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
const GOOGLE_HOST = /^(www\.)?google\.(com|cat|[a-z]{2}|com?\.[a-z]{2})$/

/** The addresses of the frames in which the services show something. */
const FRAMES = {
  cloudflare: ({ hostname }: URL) => hostname === 'challenges.cloudflare.com',
  // The badge and the check box are other frames of the same service.
  recaptcha: ({ pathname }: URL) => pathname.includes('/recaptcha/') && pathname.includes('/bframe'),
  hcaptcha: (url: URL) => isIn(url, 'hcaptcha.com') && url.href.includes('frame=challenge'),
  datadome: (url: URL) => isIn(url, 'captcha-delivery.com'),
}

interface FrameFacts {
  src: string
  width: number
  height: number
  isVisible: boolean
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

const PAGE_FACTS = `(() => {
  const placeOf = ${String(placeOf)}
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
    return { src: frame.url(), ...own, isVisible }
  } catch {
    return null
  }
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
export function kindOf({ url, title, textLength, phrases, scripts, elements, frames }: ChallengeFacts): ChallengeKind | null {
  const isShort = textLength < SHORT_PAGE
  const hasFrame = (kind: keyof typeof FRAMES, least = 0): boolean =>
    frames.some(({ src, width, height, isVisible }) => {
      const address = URL.parse(src)
      return isVisible && width >= least && height >= least && address !== null && FRAMES[kind](address)
    })
  const says = (known: string[]): boolean => isShort && known.some((phrase) => phrases.includes(phrase))
  if (
    TITLES.includes(title.trim().toLowerCase()) ||
    // Without the second part it is the script that Cloudflare puts on ordinary pages.
    scripts.some((src) => src.includes('/cdn-cgi/challenge-platform/') && src.includes('/orchestrate/')) ||
    elements.some(({ id }) => CLOUDFLARE_IDS.includes(id)) ||
    (isShort && hasFrame('cloudflare'))
  ) {
    return 'cloudflare'
  }
  if (hasFrame('recaptcha', LARGE_FRAME)) return 'recaptcha'
  if (hasFrame('hcaptcha', LARGE_FRAME)) return 'hcaptcha'
  if (hasFrame('datadome')) return 'datadome'
  if (elements.some(({ id, isVisible }) => id === PERIMETERX_ID && isVisible)) return 'perimeterx'
  const address = URL.parse(url)
  if (address && GOOGLE_HOST.test(address.hostname) && address.pathname.startsWith('/sorry/')) return 'google_sorry'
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

function isIn({ hostname }: URL, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}
