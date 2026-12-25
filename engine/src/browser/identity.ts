import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserContext } from 'patchright'

interface Brand {
  brand: string
  version: string
}

/** What a browser says about itself to pages, as `Emulation.setUserAgentOverride` takes it. */
export interface Identity {
  userAgent: string
  userAgentMetadata: {
    brands: Brand[]
    fullVersionList: Brand[]
    fullVersion: string
    platform: string
    platformVersion: string
    architecture: string
    model: string
    mobile: boolean
    bitness: string
    wow64: boolean
    formFactors: string[]
  }
}

const HINTS = ['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64', 'formFactors']

/**
 * What the same browser says with a window, made from what it says without one. `hints` is the answer of
 * `getHighEntropyValues`. Null when a value is missing: a made up one would not fit the browser.
 */
export function windowIdentity(userAgent: unknown, hints: unknown): Identity | null {
  if (typeof userAgent !== 'string' || userAgent === '' || typeof hints !== 'object' || hints === null) return null
  const { brands, fullVersionList, uaFullVersion, platform, platformVersion, architecture, model, mobile, bitness, wow64, formFactors } = hints as Record<string, unknown>
  if (!isListOf(brands, isBrand) || !isListOf(fullVersionList, isBrand) || !isListOf(formFactors, isText)) return null
  if (!isText(uaFullVersion) || !isText(platform) || !isText(platformVersion) || !isText(architecture)) return null
  if (!isText(model) || !isText(bitness) || typeof mobile !== 'boolean' || typeof wow64 !== 'boolean') return null
  return {
    userAgent: userAgent.replace('HeadlessChrome/', 'Chrome/'),
    userAgentMetadata: { brands, fullVersionList, fullVersion: uaFullVersion, platform, platformVersion, architecture, model, mobile, bitness, wow64, formFactors },
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
}

function isBrand(value: unknown): value is Brand {
  if (typeof value !== 'object' || value === null) return false
  const { brand, version } = value as Record<string, unknown>
  return isText(brand) && isText(version)
}

function isListOf<T>(value: unknown, isOne: (one: unknown) => one is T): value is T[] {
  return Array.isArray(value) && value.every(isOne)
}

/** Asks a browser that runs without a window. The folder is for the page that it opens. */
export async function readIdentity(context: BrowserContext, folder: string): Promise<Identity | null> {
  // The browser tells the hints only to a page from a safe address, which about:blank is not.
  const file = join(folder, 'empty.html')
  await writeFile(file, '')
  const page = context.pages()[0] ?? (await context.newPage())
  await page.goto(pathToFileURL(file).href)
  const { userAgent, hints } = await page.evaluate(async (names) => {
    const { navigator } = globalThis as unknown as {
      navigator: { userAgent: string; userAgentData?: { getHighEntropyValues(names: string[]): Promise<object> } }
    }
    return { userAgent: navigator.userAgent, hints: (await navigator.userAgentData?.getHighEntropyValues(names)) ?? null }
  }, HINTS)
  return windowIdentity(userAgent, hints)
}
