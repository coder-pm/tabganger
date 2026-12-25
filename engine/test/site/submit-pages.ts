const FORM_IN_FRAME = `<form method="post" action="/posted"><input id="inside" name="inside" aria-label="Inside" value="in"><button id="send" name="from" value="frame">Send frame</button></form>`

const FORM_IN_SHADOW = `<form method="post" action="/posted"><input id="deep" name="deep" aria-label="Deep" value="d">
  <select id="choice" name="choice" aria-label="Deep choice"><option>one</option><option>two</option></select>
  <button id="send" name="from" value="shadow"><slot>Send shadow</slot></button></form>`

/** Forms that are sent in the ordinary ways and controls that send nothing. */
const SUBMIT = `<form id="form" method="post" action="/posted?to=form">
    <p><label for="title">Title</label> <input id="title" name="title" value="Hello"></p>
    <input id="ticket" type="hidden" name="ticket" value="h1">
    <p><label><input id="agree" type="checkbox" name="agree" value="yes"> Agree</label></p>
    <p><button id="save" name="action" value="save"><span id="part">Save</span></button> <label id="label" for="save">Save by label</label></p>
    <p><button id="delete" name="action" value="delete" formaction="/deleted">Delete account</button></p>
    <p><button id="unknown" type="foo" name="action" value="unknown">Unknown</button></p>
    <p><input id="image" type="image" name="picture" alt="Picture" width="60" height="30"></p>
    <p><button id="plain" type="button">Plain</button> <a id="link" href="#linked">Link</a></p>
  </form>
  <form id="whole" method="post" action="/posted" style="width:300px;height:100px"><button name="action" value="whole" style="width:100%;height:100%">Whole</button></form>
  <form id="lonely" method="post" action="/posted"><input id="alone" name="alone" aria-label="Alone" value="a"></form>
  <p><label for="search">Search</label> <input id="search" value="words"></p>
  <p><textarea id="chat" name="chat" aria-label="Chat">hi</textarea></p>
  <iframe id="frame" src="/submit/frame" style="width:300px;height:100px;border:7px solid;padding:9px"></iframe>
  <div id="host">Send <b id="slotted">slotted</b></div>
  <dialog id="dialog"><form id="closing" method="dialog"><input id="answer" name="answer" aria-label="Answer"><button id="close" value="done">Close</button></form></dialog>
  <script>
    const post = (path, body) => fetch(path, { method: 'POST', body })
    for (const id of ['search', 'chat']) {
      document.getElementById(id).addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); post('/searched', event.target.value) } })
    }
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(FORM_IN_SHADOW)}
  </script>`

/** Forms that a script sends, or whose button is not what it was. */
const SCRIPTS = `<form id="form" method="post" action="/posted">
    <input name="title" value="Hello">
    <select id="sort" name="sort" aria-label="Sort"><option value="a">A</option><option value="b">B</option></select>
    <button id="first" name="action" value="first">First</button>
    <button id="hover" type="button" name="action" value="hover">Hover</button>
    <button id="down" type="button" name="action" value="down">Down</button>
    <button id="late" type="button">Late</button>
    <button id="twice" type="button">Twice</button>
    <button id="relabel" name="action" value="relabel">Relabel</button>
    <button id="rewrite" name="action" value="rewrite">Rewrite</button>
    <button id="blank" name="action" value="blank" formtarget="_blank" type="button">Blank</button>
  </form>
  <form id="fetched"><input name="note" value="n"><button id="fetch">Fetch</button></form>
  <iframe src="/submit/frame/scripts"></iframe>
  <div id="open"></div><div id="closed" style="position:relative;width:300px;height:40px"></div>
  <script>
    const by = (id) => document.getElementById(id)
    const form = by('form')
    by('sort').addEventListener('change', () => form.requestSubmit(by('first')))
    by('hover').addEventListener('mouseenter', () => { by('hover').type = 'submit' })
    by('down').addEventListener('mousedown', () => { by('down').type = 'submit' })
    by('late').addEventListener('click', () => setTimeout(() => form.requestSubmit(by('first')), 200))
    by('twice').addEventListener('click', () => { form.requestSubmit(by('first')); form.requestSubmit(by('first')) })
    by('relabel').addEventListener('click', () => { by('relabel').textContent = 'Please wait' })
    by('rewrite').addEventListener('mousedown', () => { form.elements.title.value = 'Changed' })
    by('blank').addEventListener('mousedown', () => { by('blank').type = 'submit' })
    by('fetched').addEventListener('submit', (event) => { event.preventDefault(); fetch('/fetched', { method: 'POST', body: new FormData(by('fetched')).get('note') }) })
    for (const mode of ['open', 'closed']) {
      const root = by(mode).attachShadow({ mode })
      // The button of the closed one covers all of it.
      root.innerHTML = ${JSON.stringify(FORM_IN_SHADOW)} + (mode === 'closed' ? '<style>button { position: absolute; inset: 0 }</style>' : '')
      root.querySelector('select').addEventListener('change', () => root.querySelector('form').requestSubmit(root.querySelector('button')))
    }
  </script>`

/** Names and ids that hide the properties of the form, of the document and of the window. */
const HIDING_NAMES = ['action', 'method', 'elements', 'id', 'requestSubmit', 'submit', 'isConnected', 'getRootNode', 'noValidate']
const HIDING_IDS = ['addEventListener', 'removeEventListener', 'tabganger']
const HIDING = `<form id="form" method="post" action="/posted">${HIDING_NAMES.map((name) => `<input name="${name}" value="${name}-value">`).join('')}
    <button id="send">Send</button><button id="late" type="button">Late</button></form>
  ${HIDING_IDS.map((id) => `<a id="${id}"></a>`).join('')}<img name="activeElement"><img name="elementFromPoint"><img name="querySelectorAll">
  <script>document.addEventListener('click', (event) => {
    if (event.target.id === 'late') HTMLFormElement.prototype.requestSubmit.call(event.target.form)
  })</script>`

const KINDS = `<form id="form" method="post" action="/posted">
    <p><label for="name">Name</label> <input id="name" name="name" required></p>
    <p><label for="notes">Notes</label> <textarea id="notes" name="notes"></textarea></p>
    <p><label><input id="agree" type="checkbox" name="agree"> Agree</label> <label><input id="news" type="checkbox" name="news" checked> News</label></p>
    <p><label><input id="red" type="radio" name="colour" value="red" checked> Red</label> <label><input id="blue" type="radio" name="colour" value="blue"> Blue</label></p>
    <p><label for="size">Size</label> <select id="size" name="size"><option value="s">Small</option><option value="m">Medium</option></select></p>
    <p><input id="file" type="file" name="file"> <label id="file-label" for="file">Choose a file</label> <input id="day" type="date"></p>
    <p><button id="scripted" type="button">Scripted</button> <button id="send" name="action" value="send">Send</button></p>
  </form>
  <form id="other" method="post" action="/posted"><input id="else" name="else" aria-label="Else"></form>
  <button id="chooser">Chooser</button>
  <script>
    document.getElementById('scripted').addEventListener('click', () => fetch('/scripted', { method: 'POST' }))
    document.getElementById('chooser').addEventListener('click', () => document.getElementById('file').click())
  </script>`

const SUMMARY = `<form id="form" method="post" action="/posted">
    <input id="long" name="long"><input id="longer" name="longer" aria-label="Longer"><input type="hidden" name="hidden" value="hidden-value">
    <label>Password <input type="password" name="pw" value="pw-marker"></label><input name="card_cvv" value="cvv-marker">
    <select name="exp" autocomplete="cc-exp-month"><option>01</option><option selected>month-marker</option></select>
    <label><input type="checkbox" name="off"> Off</label><label><input type="checkbox" name="on" checked> On</label>
    <input name="locked" value="stays" disabled><input name="unseen" value="u" style="display:none">
    <label>Several <select name="several" multiple><option selected>x</option><option>y</option><option selected>z</option></select></label>
    <input id="file" type="file" name="file" multiple><x-field name="own"></x-field>
    <button id="save" name="action" value="save">Save</button><button id="delete" name="action" value="delete" formaction="/deleted" formmethod="get" aria-label="Remove">Delete account</button>
  </form>
  <script>
    document.getElementById('long').value = 'l'.repeat(5000)
    document.getElementById('longer').value = 'm'.repeat(20000)
    customElements.define('x-field', class extends HTMLElement { static formAssociated = true; constructor() { super(); this.attachInternals().setFormValue('own-value') } })
  </script>`

/** Shows that a click or a key reached the page, to tell a question before the click from one after it. */
const WITNESS = `<script>for (const type of ['mousedown', 'keydown']) addEventListener(type, () => { document.documentElement.className = 'pressed' }, true)</script>`

const page = (title: string, body: string): { title: string; body: string } => ({ title, body })

const itself = (target: string, ms: number): string =>
  `<form method="post" action="/posted" target="${target}"><input name="a" value="1"></form><script>addEventListener('load', () => setTimeout(() => document.forms[0].requestSubmit(), ${ms}))</script>`

/** Sends its form in its first script. */
const FIRST = `<form method="post" action="/posted"><input name="a" value="1"></form><script>document.forms[0].requestSubmit()</script>`

/** The number of the last page of `/submit/first/chain`. */
export const CHAIN_END = 12

/** The bodies of the pages with forms to send, by their paths. */
export const SUBMIT_PAGES: Record<string, { title: string; body: string }> = {
  '/submit': page('Submit', WITNESS + SUBMIT),
  '/submit/frame': page('Frame', WITNESS + FORM_IN_FRAME),
  '/submit/frame/scripts': page(
    'Frame',
    `${FORM_IN_FRAME}<button id="go">Go</button><script>document.getElementById('go').addEventListener('click', () => document.querySelector('form').requestSubmit(document.getElementById('send')))</script>`,
  ),
  '/submit/scripts': page('Scripts', WITNESS + SCRIPTS),
  '/submit/hiding': page('Hiding', HIDING),
  '/submit/kinds': page('Kinds', KINDS),
  '/submit/summary': page('Summary', SUMMARY),
  // Sends its form by itself a moment after the load.
  '/submit/itself': page('Itself', itself('_self', 150)),
  '/submit/first': page('First', FIRST),
  // Does the same and goes on to itself a moment later, until the number in the query is the last one. With
  // `sites` every other page is one of another site. The forms in the closed shadow root make the engine look
  // longer, so that a page often leaves in the middle of a look.
  '/submit/first/chain': page(
    'Chain',
    `${FIRST}<div id="host"></div><script>
      document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<form></form>'.repeat(80)
      const next = new URL(location.href)
      const n = Number(next.searchParams.get('n'))
      next.searchParams.set('n', n + 1)
      if (next.searchParams.has('sites')) next.hostname = next.hostname === 'localhost' ? '127.0.0.1' : 'localhost'
      if (n < ${CHAIN_END}) setTimeout(() => location.replace(next), (n % 3) * 20)
      else document.body.insertAdjacentHTML('beforeend', '<p id="end">End</p>')
    </script>`,
  ),
  // Has the browser load the next one ahead.
  '/submit/ahead': page('Ahead', `<a id="link" href="/submit/later">Later</a><script type="speculationrules">{"prerender":[{"urls":["/submit/later"],"eagerness":"immediate"}]}</script>`),
  // Sends its form as soon as it is the page of the tab.
  '/submit/later': page(
    'Later',
    `<form method="post" action="/posted"><input name="a" value="1"></form><script>
      const send = () => document.forms[0].requestSubmit()
      if (document.prerendering) document.addEventListener('prerenderingchange', send, { once: true })
      else send()
    </script>`,
  ),
  // Late enough for the guard to be there also on a slow computer.
  '/submit/itself/blank': page('Itself', itself('_blank', 1_500)),
}
