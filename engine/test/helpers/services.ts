import type { Acting } from './acting.ts'

export const SERVICES = {
  reCAPTCHA: 'https://www.google.com/recaptcha/api2/anchor?k=x',
  hCaptcha: 'https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox',
  Cloudflare: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/auto/normal',
}

/**
 * The test answers in place of the services. Nothing goes out, because the browser of a test can not resolve their
 * names (see offline.ts). Returns the paths that a form was sent to.
 */
export async function playServices(acting: Acting, body: string): Promise<string[]> {
  const posts: string[] = []
  await acting.open('/')
  for (const { host } of Object.values(SERVICES).map((address) => new URL(address))) {
    await acting.engine.context(acting.profileId).route(`https://${host}/**`, async (route) => {
      if (route.request().method() === 'POST') posts.push(new URL(route.request().url()).pathname)
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Box</title>${body}` })
    })
  }
  return posts
}
