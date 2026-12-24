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
}

interface Request {
  body: string
  cookies: Map<string, string>
  query: URLSearchParams
}

type Handler = (request: Request, response: ServerResponse) => void

/** On the page /private and in its script. */
export const PRIVATE_TEXT = 'private-page-text'

const THIRTY_DAYS = 30 * 24 * 60 * 60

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
  'GET /download': (_request, response) => {
    page(response, 'Download', '<a href="/files/report.txt">Report</a>')
  },
  'GET /files/report.txt': (_request, response) => {
    response.setHeader('Content-Type', 'text/plain')
    response.setHeader('Content-Disposition', 'attachment; filename="report.txt"')
    response.end('report\n')
  },
}

export async function startSite(): Promise<Site> {
  const posts: Site['posts'] = []
  const dropped: Site['dropped'] = []
  const server = createServer((message, response) => {
    void readBody(message).then((body) => {
      const { pathname: path, searchParams: query } = new URL(message.url ?? '/', 'http://127.0.0.1')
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
