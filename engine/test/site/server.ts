import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Site {
  url: string
  close(): Promise<void>
  /** Every POST the site received, oldest first. */
  posts: Array<{ path: string; body: string }>
  /** Paths of answers that the browser gave up on, oldest first. */
  dropped: string[]
  /** Paths of all requests, oldest first. */
  asked: string[]
}

interface Request {
  body: string
  cookies: Map<string, string>
  query: URLSearchParams
}

type Handler = (request: Request, response: ServerResponse) => void

/** On the page /private and in its script. */
export const PRIVATE_TEXT = 'private-page-text'

/** The height of a section of /long in CSS pixels. */
export const SECTION = 700

/** Colours of /long that are not the colour of a section. */
export const MARKS = {
  fixed: 'rgb(255,0,255)',
  sticky: 'rgb(0,255,255)',
  waiting: 'rgb(128,128,128)',
  image: 'rgb(255,255,0)',
  seen: 'rgb(0,0,255)',
  screenOnly: 'rgb(255,128,0)',
}

/** The colour of a section of /long. No two of the first 200 are alike. */
export function sectionColour(n: number): string {
  return `rgb(${(n * 53) % 200},${(n * 97) % 200},${(n * 151) % 200})`
}

const THIRTY_DAYS = 30 * 24 * 60 * 60

const WAITING_IMAGE = `data:image/svg+xml,${encodeURIComponent(square(MARKS.waiting))}`

const ROUTES: Record<string, Handler> = {
  'GET /': (_request, response) => page(response, 'Home', '<p>Home</p>'),
  'GET /login': (_request, response) => {
    page(
      response,
      'Log in',
      `<form method="post" action="/login">
        <label>User name <input name="username"></label>
        <label>Password <input name="password" type="password"></label>
        <button type="submit">Log in</button>
      </form>`,
    )
  },
  'POST /login': ({ body }, response) => {
    const username = new URLSearchParams(body).get('username') ?? ''
    response.setHeader('Set-Cookie', [
      `sid=${encodeURIComponent(username)}; Path=/; HttpOnly; Max-Age=${THIRTY_DAYS}`,
      'visit=1; Path=/',
    ])
    redirect(response, '/account')
  },
  'GET /account': ({ cookies }, response) => {
    const username = cookies.get('sid')
    if (!username) return redirect(response, '/login')
    page(response, 'Account', `<p id="user">Signed in as ${escapeHtml(username)}</p>`)
  },
  'GET /logout': (_request, response) => {
    response.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; Max-Age=0')
    redirect(response, '/login')
  },
  'GET /dialog': (_request, response) => {
    page(
      response,
      'Dialog',
      `<button id="delete">Delete</button><p id="answer"></p>
      <script>
        document.getElementById('delete').addEventListener('click', () => {
          document.getElementById('answer').textContent = String(confirm('Delete?'))
        })
      </script>`,
    )
  },
  // Sets the cookie `private` to the value in the query and lets the browser cache page and script.
  'GET /private': ({ query }, response) => {
    response.setHeader('Set-Cookie', `private=${encodeURIComponent(query.get('cookie') ?? '')}; Path=/`)
    response.setHeader('Cache-Control', 'max-age=3600')
    page(response, 'Private', `<p>${PRIVATE_TEXT}</p><script src="/private.js"></script>`)
  },
  'GET /private.js': (_request, response) => {
    response.setHeader('Content-Type', 'text/javascript')
    response.setHeader('Cache-Control', 'max-age=3600')
    // Long enough for the browser to keep the compiled code too.
    const lines = Array.from({ length: 2_000 }, (_, n) => `if (n === ${n}) return '${PRIVATE_TEXT} ${n}'`)
    response.end(`window.find = (n) => {\n${lines.join('\n')}\n}\nfind(1)`)
  },
  // Answers after the time in the query.
  'GET /slow': ({ query }, response) => {
    setTimeout(() => page(response, 'Slow', '<p>Slow</p>'), Number(query.get('ms')))
  },
  // Starts and never finishes loading.
  'GET /never': (_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.write('<!doctype html><html lang="en"><title>Never</title><body><p>Never done</p>')
  },
  // A script that loops forever: at once after the load or after the time in the query.
  'GET /loop': ({ query }, response) => {
    const after = query.get('ms')
    const start = after === null ? 'loop()' : `setTimeout(loop, ${Number(after)})`
    page(response, 'Loop', `<script>function loop() { for (;;); } window.addEventListener('load', () => { ${start} })</script>`)
  },
  // Opens a tab by itself, which the browser may block, and on a click.
  'GET /popup': (_request, response) => {
    page(response, 'Popup', `<a id="open" href="/alert" target="_blank">Open</a><script>window.open('/')</script>`)
  },
  // Opens /surprise on a click after the time in the query. With `close` it closes itself right after.
  'GET /opener': ({ query }, response) => {
    const open = `window.open('/surprise', '_blank'${query.has('noopener') ? ", 'noopener'" : ''})${query.has('close') ? '; window.close()' : ''}`
    page(response, 'Opener', `<button onclick="setTimeout(() => { ${open} }, ${Number(query.get('ms') ?? 0)})">Open</button>`)
  },
  // A download and a question right after the load.
  'GET /surprise': (_request, response) => {
    page(response, 'Surprise', `<script>location.href = '/files/report.txt'; setTimeout(() => confirm('Sure?'), 100)</script>`)
  },
  // Goes on to itself again and again.
  'GET /restless': (_request, response) => {
    page(response, 'Restless', `<script>setTimeout(() => { location.href = '/restless?' + Math.random() }, 0)</script>`)
  },
  // Asks for a user name and a password in a dialog of the browser.
  'GET /basic': (_request, response) => {
    response.statusCode = 401
    response.setHeader('WWW-Authenticate', 'Basic realm="secret-marker"')
    page(response, 'Basic', '<p>Sign in</p>')
  },
  // Asks something while it loads and again when it is left.
  'GET /alert': (_request, response) => {
    page(
      response,
      'Alert',
      `<p id="answer"></p><script>
        document.getElementById('answer').textContent = String(confirm('Sure?'))
        window.addEventListener('beforeunload', (event) => event.preventDefault())
      </script>`,
    )
  },
  // `n` sections of 700 pixels, each with its own colour and label. Sections 0, 4, 8 and so on have
  // an image with loading="lazy", sections 2, 6, 10 and so on one that a script loads when it is
  // seen. The last but one has a text that changes when it is seen. With `more` the page grows at its
  // end by 10 sections, that many times.
  'GET /long': ({ query }, response) => {
    const count = Number(query.get('n') ?? 40)
    const section = (n: number): string =>
      `<section style="background:${sectionColour(n)}"><h2>Section ${n}</h2>${
        n % 4 === 0
          ? `<img loading="lazy" src="/late.svg?n=${n}">`
          : n % 4 === 2
            ? `<img src="${WAITING_IMAGE}" data-late="/late.svg?n=${n}">`
            : ''
      }${n === 0 ? '<p class="screen">Only on a screen</p>' : ''}${n === count - 2 ? '<p id="late">Not seen</p>' : ''}</section>`
    const sections = (from: number, to: number): string =>
      Array.from({ length: to - from }, (_, n) => section(from + n)).join('')
    if (query.has('from')) {
      setTimeout(() => response.end(sections(Number(query.get('from')), count)), 400)
      return
    }
    page(
      response,
      escapeHtml(query.get('title') ?? 'Long page'),
      `<style>
        body { margin: 0; font: 16px sans-serif }
        section { height: ${SECTION}px; overflow: hidden }
        h2 { margin: 20px }
        img { display: block; width: 100px; height: 100px; margin-left: 20px }
        .fixed { position: fixed; right: 0; bottom: 0; left: 0; height: 30px; background: ${MARKS.fixed} }
        .sticky { position: sticky; top: 0; height: 20px; margin-bottom: -20px; background: ${MARKS.sticky} }
        .screen { width: 100px; height: 100px; margin: 20px; background: ${MARKS.screenOnly} }
        #late { width: 100px; height: 100px; margin: 20px; background: ${MARKS.waiting} }
        #late.seen { background: ${MARKS.seen} }
        @media print { .screen { display: none } }
      </style>
      <div class="fixed"></div>
      ${section(0)}<div class="sticky"></div>${sections(1, count)}
      <script>
        const seen = (element, then) => new IntersectionObserver((entries, observer) => {
          if (!entries.some((entry) => entry.isIntersecting)) return
          observer.disconnect()
          then()
        }).observe(element)
        for (const image of document.querySelectorAll('[data-late]')) seen(image, () => { image.src = image.dataset.late })
        const late = document.getElementById('late')
        seen(late, () => { late.textContent = 'Seen'; late.className = 'seen' })
        let count = ${count}
        const grow = (left) => left > 0 && seen(document.querySelector('section:last-of-type'), async () => {
          const answer = await fetch('/long?from=' + count + '&n=' + (count + 10))
          document.body.insertAdjacentHTML('beforeend', await answer.text())
          count += 10
          grow(left - 1)
        })
        grow(${Number(query.get('more') ?? 0)})
      </script>`,
    )
  },
  // Answers late, so a picture that does not wait misses it.
  'GET /late.svg': (_request, response) => {
    response.setHeader('Content-Type', 'image/svg+xml')
    setTimeout(() => response.end(square(MARKS.image)), 600)
  },
  // The colours of the first sections of /long and the marks, in squares of 20 pixels, 10 in a row.
  'GET /colours': ({ query }, response) => {
    const colours = [...Object.values(MARKS), ...Array.from({ length: Number(query.get('n')) }, (_, n) => sectionColour(n))]
    const squares = colours.map(
      (colour, n) =>
        `<div style="position:absolute;left:${(n % 10) * 20}px;top:${Math.floor(n / 10) * 20}px;width:20px;height:20px;background:${colour}"></div>`,
    )
    page(response, 'Colours', squares.join(''))
  },
  'GET /download': (_request, response) => {
    page(response, 'Download', '<a href="/files/report.txt">Report</a>')
  },
  'GET /files/report.txt': (_request, response) => {
    response.setHeader('Content-Type', 'text/plain')
    response.setHeader('Content-Disposition', 'attachment; filename="report.txt"')
    response.end('report\n')
  },
}

function square(colour: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="${colour}"/></svg>`
}

export async function startSite(): Promise<Site> {
  const posts: Site['posts'] = []
  const dropped: Site['dropped'] = []
  const asked: Site['asked'] = []
  const server = createServer((message, response) => {
    void readBody(message).then((body) => {
      const { pathname: path, searchParams: query } = new URL(message.url ?? '/', 'http://127.0.0.1')
      asked.push(path)
      if (message.method === 'POST') posts.push({ path, body })
      response.once('close', () => {
        if (!response.writableFinished) dropped.push(path)
      })
      const handler = ROUTES[`${message.method} ${path}`]
      if (handler) return handler({ body, cookies: parseCookies(message.headers.cookie), query }, response)
      response.statusCode = 404
      page(response, 'Not found', '<p>Not found</p>')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    dropped,
    asked,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

async function readBody(message: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of message) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parseCookies(header = ''): Map<string, string> {
  const pairs = header.split('; ').map((pair) => pair.split('='))
  return new Map(pairs.map(([name = '', value = '']) => [name, decodeURIComponent(value)]))
}

function page(response: ServerResponse, title: string, body: string): void {
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  response.end(`<!doctype html><html lang="en"><title>${title}</title><body>${body}</body></html>`)
}

function redirect(response: ServerResponse, path: string): void {
  response.statusCode = 303
  response.setHeader('Location', path)
  response.end()
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`)
}
