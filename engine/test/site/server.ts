import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CHALLENGE_PAGES, challengePage } from './challenge-pages.ts'
import { COMPOSER_PAGES } from './composer-pages.ts'
import { FORM_PAGES } from './form-pages.ts'
import { Forum } from './forum.ts'
import { escapeHtml } from './html.ts'
import { SUBMIT_PAGES } from './submit-pages.ts'

export interface Site {
  url: string
  close(): Promise<void>
  /** Every POST the site received, oldest first. */
  posts: Array<{ path: string; body: string }>
  /** Paths of answers that the browser gave up on, oldest first. */
  dropped: string[]
  /** Paths of all requests, oldest first. */
  asked: string[]
  /** The headers of the same requests. */
  headers: IncomingHttpHeaders[]
}

interface Request {
  body: string
  cookies: Map<string, string>
  query: URLSearchParams
}

type Handler = (request: Request, response: ServerResponse) => void

/** On the page /private and in its script. */
export const PRIVATE_TEXT = 'private-page-text'

/** What /files/slow.bin sends. */
export const SLOW_FILE = Buffer.alloc(4_000, 'slow file ')

/** The height of a section of /long in CSS pixels. */
export const SECTION = 700

/** The height of a block of /blocks in CSS pixels. */
export const BLOCK = 500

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

const TALL_EXTRAS: Record<string, string> = {
  // In the middle of the window, with a first row in a colour of its own.
  box: `<div id="box" class="box" style="height:700px;margin:40px"><p></p><div></div></div>
    <script>document.getElementById('box').addEventListener('scroll', (event) => { event.target.title = 'moved' })</script>`,
  // Closed until a test opens it.
  menu: `<div id="menu" class="box" hidden style="position:fixed;inset:200px"><p></p><div></div></div>
    <script>
      let deepest = 0
      const menu = document.getElementById('menu')
      menu.addEventListener('scroll', () => { deepest = Math.max(deepest, menu.scrollTop); menu.title = String(deepest) })
    </script>`,
  // The wheel reaches only the frame, wherever the mouse is.
  frame: `<iframe style="position:fixed;inset:0;width:100%;height:100%;border:0;opacity:0" srcdoc="<body style='height:9000px'>"></iframe>`,
  // Does not let the page move until 2.3 seconds after the first try.
  intro: `<script>
      let first = 0
      addEventListener('scroll', () => {
        if (scrollY === 0) return
        first ||= Date.now()
        if (Date.now() - first < 2300) scrollTo(0, 0)
      })
    </script>`,
  // Changes its colour under the mouse.
  card: `<style>#card { position: fixed; inset: 30%; background: ${sectionColour(4)} } #card:hover { background: ${MARKS.fixed} }</style>
    <div id="card"></div>`,
  // An image that starts after the load and never comes.
  waiting: `<img id="waiting"><script>addEventListener('load', () => { document.getElementById('waiting').src = '/silent' })</script>`,
}

const ROUTES: Record<string, Handler> = {
  ...Object.fromEntries(
    Object.entries({ ...FORM_PAGES, ...SUBMIT_PAGES, ...COMPOSER_PAGES, ...CHALLENGE_PAGES }).map(([path, { title, body }]): [string, Handler] => [
      `GET ${path}`,
      (_request, response) => page(response, title, body),
    ]),
  ),
  // Shows the `sign` of a challenge. With `ms` it goes after that time, in the way that `by` names.
  'GET /challenge': ({ query }, response) => {
    const { title, body } = challengePage(query)
    page(response, title, body)
  },
  // Where a challenge page sends its form.
  'POST /challenge': (_request, response) => page(response, 'Cleared', '<p>Welcome</p>'),
  // For a script. The page stays.
  'POST /sent': (_request, response) => response.end(),
  // Takes a request of a script on another site.
  ...Object.fromEntries(
    ['OPTIONS', 'POST', 'DELETE'].map((method): [string, Handler] => [
      `${method} /shared`,
      (_request, response) => {
        response.setHeader('Access-Control-Allow-Origin', '*')
        response.setHeader('Access-Control-Allow-Methods', 'DELETE')
        response.end()
      },
    ]),
  ),
  // Shows it after the time in the query.
  'POST /slow': ({ query }, response) => {
    setTimeout(() => page(response, 'Posted', '<p>Posted</p>'), Number(query.get('ms'))).unref()
  },
  // Shows what arrived.
  'POST /posted': (_request, response) => page(response, 'Posted', '<p>Posted</p>'),
  'POST /uploaded': ({ body }, response) => {
    const [, name = '', content = ''] = /filename="([^"]*)"[^]*?\r\n\r\n([^]*)\r\n--/.exec(body) ?? []
    page(response, 'Uploaded', `<p id="file">${escapeHtml(name)} ${Buffer.byteLength(content)}</p>`)
  },
  // The HTML that a test has put into the query. See `given`. With `hints` the site asks for detailed client hints.
  'GET /given': ({ query }, response) => {
    if (query.has('hints')) response.setHeader('Accept-CH', 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List')
    page(response, 'Given', query.get('body') ?? '')
  },
  // The same for a script, for example of a service worker.
  'GET /script': ({ query }, response) => {
    response.setHeader('Content-Type', 'text/javascript')
    response.end(query.get('body') ?? '')
  },
  // The browser stays where it is.
  'GET /no-content': (_request, response) => {
    response.statusCode = 204
    response.end()
  },
  // A text of `n` characters.
  'GET /text': ({ query }, response) => page(response, 'Text', `<p>${'x'.repeat(Number(query.get('n')))}</p>`),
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
  // Never answers.
  'GET /silent': () => {},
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
  // 24 sections, four on a page of A4, with elements that stay in place while the page scrolls: a bar at the top, a box
  // at the lower right, one in an open shadow root and one in a block halfway down. The box is a form whose field
  // has the name of a property. With `back` the page takes every inline position away at once. Each `parked`
  // adds a panel. `right`, `moved`, `left`, `moved-left`, `above` and `below` lie outside of the window, `half-out`
  // reaches out of it and `menu` is a bar with a closed menu beside the window.
  'GET /in-place': ({ query }, response) => {
    const section = (n: number): string => `<section><h2>Section ${n}</h2><p>${'Words of the section. '.repeat(20)}</p></section>`
    const parked = query.getAll('parked').map((id) => `<div id="${id}" class="parked">PARKMARK${id === 'menu' ? '<div id="closed"></div>' : id === 'bar-out' ? '<div id="out"></div>' : ''}</div>`).join('')
    const sections = (from: number, to: number): string => Array.from({ length: to - from }, (_, n) => section(from + n)).join('')
    page(
      response,
      'In place',
      `<style>
        body { margin: 0; font: 16px sans-serif }
        section { height: 74.25mm; overflow: hidden }
        h2 { margin: 0; font-size: 20px }
        #bar { position: fixed; top: 0; right: 0; left: 0; height: 40px; background: ${MARKS.fixed} }
        #box { position: fixed; right: 20px; bottom: 20px; width: 200px; height: 60px; background: ${MARKS.sticky} }
        #around { position: relative }
        #half { position: fixed; top: 100px; left: 300px; background: ${MARKS.image} }
        .parked { position: fixed; width: 400px; height: 150px; background: ${MARKS.image} }
        #right { top: 0; right: -400px }
        #moved { top: 0; right: 0; transform: translateX(100%) }
        #left { top: 0; left: -400px }
        #moved-left { top: 0; left: 0; transform: translateX(-100%) }
        #half-out { top: 0; right: -200px }
        #above { top: -200px; left: 0 }
        #below { top: 100%; left: 0 }
        #thin { top: 0; left: 0; width: 0 }
        #menu { top: 300px; right: 0; left: 0; width: auto; height: 50px }
        #closed { position: absolute; left: 100%; width: 400px; height: 50px }
        #bar-out { top: 400px; right: 0; left: 0; width: auto; height: 50px }
        #out { position: absolute; left: 100%; width: 8px; height: 50px }
      </style>
      <div id="bar" style="position: fixed !important;">BARMARK</div>
      <form id="box" style="color: rgb(0, 0, 255);"><input type="hidden" name="style">BOXMARK</form>
      <div id="host"></div>${parked}
      ${sections(0, 12)}<div id="around"><div id="half">HALFMARK</div>${sections(12, 13)}</div>${sections(13, 24)}
      <script>
        const root = document.getElementById('host').attachShadow({ mode: 'open' })
        root.innerHTML = '<p id="root" style="">ROOTMARK</p><style>p { position: fixed; top: 200px; left: 500px; margin: 0 }</style>'
        if (${query.has('back')}) {
          const observer = new MutationObserver((records) => { for (const { target } of records) target.attributeStyleMap.delete('position') })
          for (const tree of [document, root]) observer.observe(tree, { subtree: true, attributes: true, attributeFilter: ['style'] })
        }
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
  // `n` blocks of 500 pixels in the colours of the sections of /long and no text at all. With
  // `gradient` one element draws them all.
  'GET /blocks': ({ query }, response) => {
    const count = Number(query.get('n') ?? 14)
    const width = query.has('width') ? `width:${Number(query.get('width'))}px;` : ''
    const all = Array.from({ length: count }, (_, n) => n)
    const stripes = all.map((n) => `${sectionColour(n)} ${n * BLOCK}px ${(n + 1) * BLOCK}px`)
    const blocks = query.has('gradient')
      ? `<div style="${width}height:${count * BLOCK}px;background:linear-gradient(${stripes.join()})"></div>`
      : all.map((n) => `<div style="${width}height:${BLOCK}px;background:${sectionColour(n)}"></div>`).join('')
    page(response, 'Blocks', `<style>body { margin: 0 }</style>${blocks}`)
  },
  // A page of 7,300 pixels with a block near its end that changes when it is seen. `with` adds
  // something that gets in the way of the wheel or of the end of a capture.
  'GET /tall': ({ query }, response) => {
    const extra = TALL_EXTRAS[query.get('with') ?? ''] ?? ''
    page(
      response,
      'Tall',
      `<style>
        body { margin: 0; height: 7300px; background: ${sectionColour(1)} }
        .box { overflow: auto; background: ${sectionColour(2)} }
        .box div { height: 12000px }
        .box p { margin: 0; height: 100px; background: ${sectionColour(3)} }
        #late { position: absolute; top: 7000px; width: 100px; height: 100px; background: ${MARKS.waiting} }
        #late.seen { background: ${MARKS.seen} }
      </style>
      ${extra}
      <div id="late"></div>
      <script>
        const late = document.getElementById('late')
        new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) late.className = 'seen'
        }).observe(late)
      </script>`,
    )
  },
  // A long page that goes to the address `to` once the event `on` happens in its window.
  'GET /leaves': ({ query }, response) => {
    const [on, to] = [query.get('on'), query.get('to') ?? '/blocks?n=40'].map((value) => JSON.stringify(value))
    page(
      response,
      'Leaves',
      `<style>body { margin: 0; height: 20000px; background: ${sectionColour(50)} }</style>
      <script>addEventListener(${on}, () => { location.href = ${to} })</script>`,
    )
  },
  'GET /download': (_request, response) => {
    page(response, 'Download', '<a href="/files/report.txt">Report</a>')
  },
  'GET /files/report.txt': (_request, response) => {
    response.setHeader('Content-Type', 'text/plain')
    response.setHeader('Content-Disposition', 'attachment; filename="report.txt"')
    response.end('report\n')
  },
  // A file that takes about 3 seconds.
  'GET /files/slow.bin': (_request, response) => {
    response.setHeader('Content-Type', 'application/octet-stream')
    response.setHeader('Content-Length', SLOW_FILE.length)
    response.setHeader('Content-Disposition', 'attachment; filename="slow.bin"')
    const part = SLOW_FILE.length / 4
    for (let n = 0; n < 4; n++) setTimeout(() => response.write(SLOW_FILE.subarray(n * part, (n + 1) * part)), n * 1_000)
  },
}

/** The path of a page with this body. */
export function given(body: string): string {
  return `/given?body=${encodeURIComponent(body)}`
}

function square(colour: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="${colour}"/></svg>`
}

/** Without a port it takes any free one. */
export async function startSite(port = 0): Promise<Site> {
  const forum = new Forum()
  const posts: Site['posts'] = []
  const dropped: Site['dropped'] = []
  const asked: Site['asked'] = []
  const headers: Site['headers'] = []
  const server = createServer((message, response) => {
    void readBody(message).then((body) => {
      const { pathname: path, searchParams: query } = new URL(message.url ?? '/', 'http://127.0.0.1')
      asked.push(path)
      headers.push(message.headers)
      if (message.method === 'POST') posts.push({ path, body })
      response.once('close', () => {
        if (!response.writableFinished) dropped.push(path)
      })
      const handler = ROUTES[`${message.method} ${path}`]
      if (handler) return handler({ body, cookies: parseCookies(message.headers.cookie), query }, response)
      if (answerForum(forum, message.method, path, body, response)) return
      response.statusCode = 404
      page(response, 'Not found', '<p>Not found</p>')
    })
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  const { port: opened } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${opened}`,
    posts,
    dropped,
    asked,
    headers,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** Returns false when the forum has no such page. */
function answerForum(forum: Forum, method: string | undefined, path: string, body: string, response: ServerResponse): boolean {
  if (method === 'POST') {
    const answer = forum.post(path, body)
    if (answer && 'redirect' in answer) redirect(response, answer.redirect)
    else if (answer) response.end(answer.html)
    return answer !== null
  }
  const shown = forum.page(path)
  if (shown) page(response, shown.title, shown.body)
  return shown !== null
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
