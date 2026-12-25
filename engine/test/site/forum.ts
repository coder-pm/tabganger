import { escapeHtml } from './html.ts'

interface Post {
  author: string
  /** In ISO 8601. */
  at: string
  text: string
}

interface Thread {
  title: string
  posts: Post[]
  /** How a reply gets to the server. Null closes the thread. */
  reply: 'form' | 'script' | null
}

const STYLE = `<style>
  body { max-width: 42em; margin: 2em auto; padding: 0 1em; font: 16px/1.5 sans-serif }
  article { margin: 1em 0; padding: 0.5em 1em; border: 1px solid #ccc }
  article p { white-space: pre-wrap }
  time { color: #666 }
  textarea, [contenteditable] { box-sizing: border-box; width: 100%; min-height: 6em; padding: 0.5em; border: 1px solid #888; font: inherit }
</style>`

const PLACES = ['the pond', 'the old orchard', 'the bridge', 'the reed bed', 'the football pitch', 'the car park behind the library']
const BIRDS = ['a wren', 'two robins', 'a grey heron', 'nine starlings', 'a pair of coots', 'a great spotted woodpecker', 'one very loud jay']
const DETAILS = [
  'It stayed for about ten minutes and then went off towards the houses.',
  'The light was poor, so I wrote down the shape and looked it up at home.',
  'A dog came by and that was the end of it.',
  'I had the small binoculars with me and they were enough.',
  'The path is muddy after the rain, take boots if you go.',
]

/** A board with three threads. A reply shows up in its thread for as long as the server runs. */
export class Forum {
  readonly #threads: Record<string, Thread> = {
    1: {
      title: 'How do you keep dahlia bulbs over the winter?',
      reply: 'form',
      posts: [
        { author: 'fernanda', at: '2026-12-18T09:12:00Z', text: 'Last year mine went soft in the cellar. It has about 12 degrees. Is that too warm?' },
        { author: 'old_spade', at: '2026-12-18T17:40:00Z', text: 'A little. Mine lie in dry sand at 5 to 8 degrees. Look at them once a month and throw out the soft ones.' },
      ],
    },
    2: {
      title: 'Which knot for a washing line?',
      reply: 'script',
      posts: [
        { author: 'peg_and_line', at: '2026-12-20T08:05:00Z', text: 'The line gets slack after every wash. I want a knot that I can pull tight again.' },
        { author: 'harbour_tom', at: '2026-12-20T11:31:00Z', text: 'A taut-line hitch at one end and a bowline at the other.' },
      ],
    },
    3: { title: 'Birds seen in the park, the long list', reply: null, posts: birds(200) },
  }

  /** Null when there is no such page. */
  page(path: string): { title: string; body: string } | null {
    if (path === '/forum') {
      const rows = Object.entries(this.#threads).map(
        ([id, { title, posts }]) => `<li><a href="/forum/${id}">${title}</a><br>${posts.length} posts, the last one ${time(posts.at(-1)?.at ?? '')}</li>`,
      )
      return { title: 'The Shed', body: `${STYLE}<h1>The Shed</h1><p>A board about gardens, knots and birds.</p><ul>${rows.join('')}</ul>` }
    }
    const [, id = ''] = /^\/forum\/(\d+)$/.exec(path) ?? []
    const thread = this.#threads[id]
    if (!thread) return null
    const { title, posts } = thread
    const shown = `<p><a href="/forum">All threads</a></p><h1>${title}</h1><div id="posts">${posts.map(article).join('')}</div>`
    return { title: `${title} - The Shed`, body: STYLE + shown + replyBox(id, thread) }
  }

  /** Takes the body of a POST. Returns what the server answers: another page or a piece of HTML. Null when there is no such thread. */
  post(path: string, body: string): { redirect: string } | { html: string } | null {
    const [, id = ''] = /^\/forum\/(\d+)\/replies$/.exec(path) ?? []
    const thread = this.#threads[id]
    if (!thread?.reply) return null
    const text = thread.reply === 'form' ? (new URLSearchParams(body).get('text') ?? '').replaceAll('\r\n', '\n') : body
    const post = { author: 'you', at: new Date().toISOString(), text }
    thread.posts.push(post)
    return thread.reply === 'form' ? { redirect: `/forum/${id}` } : { html: article(post) }
  }
}

function replyBox(id: string, { reply }: Thread): string {
  if (reply === null) return '<p>This thread is closed.</p>'
  if (reply === 'form') {
    return `<h2>Reply</h2><form method="post" action="/forum/${id}/replies"><textarea name="text" aria-label="Your reply"></textarea><p><button>Send reply</button></p></form>`
  }
  return `<h2>Reply</h2><div id="text" contenteditable role="textbox" aria-multiline="true" aria-label="Your reply"></div><p><button id="send">Send reply</button></p>
    <script>
      document.getElementById('send').addEventListener('click', async () => {
        const text = document.getElementById('text')
        const answer = await fetch('/forum/${id}/replies', { method: 'POST', body: text.innerText })
        document.getElementById('posts').insertAdjacentHTML('beforeend', await answer.text())
        text.textContent = ''
      })
    </script>`
}

function article({ author, at, text }: Post): string {
  return `<article><strong>${author}</strong> ${time(at)}<p>${escapeHtml(text)}</p></article>`
}

function time(at: string): string {
  return `<time datetime="${at}">${at.slice(0, 10)}</time>`
}

function birds(count: number): Post[] {
  return Array.from({ length: count }, (_, n) => {
    const [place = '', bird = '', detail = '', other = ''] = [PLACES[n % PLACES.length], BIRDS[n % BIRDS.length], DETAILS[n % DETAILS.length], DETAILS[(n + 2) % DETAILS.length]]
    return {
      author: ['marsh_walker', 'early_owl', 'fernanda'][n % 3] ?? '',
      at: new Date(Date.UTC(2026, 4, 1 + n, 6, (n * 7) % 60)).toISOString(),
      text: `Entry ${n + 1}. Today at ${place} I saw ${bird}. ${detail} ${other}`,
    }
  })
}
