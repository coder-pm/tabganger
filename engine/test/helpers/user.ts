import assert from 'node:assert/strict'
import type { PatchrightSession } from '../../src/browser/patchright.ts'

type Context = PatchrightSession['context']
export type Page = ReturnType<Context['pages']>[number]

/** The tab the user looks at after Open Browser. */
export function firstTab(context: Context): Page {
  const [page] = context.pages()
  assert.ok(page)
  return page
}

/** The browser's own id of a tab. */
async function targetIdOf(context: Context, page: Page): Promise<string> {
  const protocol = await context.newCDPSession(page)
  const { targetInfo } = await protocol.send('Target.getTargetInfo')
  await protocol.detach()
  return targetInfo.targetId
}

/** The browser's own id of the window that a tab is in. */
export async function windowIdOf(context: Context, page: Page): Promise<number> {
  const browser = await context.browser()?.newBrowserCDPSession()
  assert.ok(browser)
  const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId: await targetIdOf(context, page) })
  await browser.detach()
  return windowId
}

export async function logIn(page: Page, siteUrl: string, username: string): Promise<void> {
  await page.goto(`${siteUrl}/login`)
  await page.fill('[name=username]', username)
  await page.fill('[name=password]', 'any-password')
  await page.click('button')
  await page.waitForURL(`${siteUrl}/account`)
}

/** What /account shows, or the path the site sent the user to. */
export async function account(page: Page, siteUrl: string): Promise<string> {
  await page.goto(`${siteUrl}/account`)
  const path = new URL(page.url()).pathname
  return path === '/account' ? page.innerText('#user') : path
}
