/** Sends the text of an element to /sent, as the scripts of many sites do. */
const SCRIPT = `<script>
  const by = (id) => document.getElementById(id)
  const textOf = (node) => ('value' in node ? node.value : node.innerText)
  const post = (text) => fetch('/sent', { method: 'POST', body: text })
  const on = (id, work) => by(id).addEventListener('click', work)
</script>`

const BOX = 'style="min-height:30px;border:1px solid"'

/** Buttons for the look of the text in a row without a role. */
const FORUM = `<h1>How do I start</h1><h2>Reply</h2>
  <div><button id="bold">B</button><button id="italic">I</button><a id="insert" href="#">Link</a></div>
  <div id="text" contenteditable aria-label="Reply" ${BOX}></div>
  <button id="post">Post</button>
  <h2>Other threads</h2><a id="other" href="/threads">All threads</a>
  <script>on('insert', (event) => event.preventDefault()); on('post', () => post(textOf(by('text'))))</script>`

const MARKDOWN = `<h2>Add a comment</h2>
  <div role="tablist"><button id="write" role="tab" aria-selected="true">Write</button><button id="preview" role="tab" aria-selected="false">Preview</button></div>
  <div role="toolbar" aria-label="Formatting"><button id="bold">Bold</button><button id="quote"><svg width="16" height="16"></svg></button></div>
  <textarea id="text" aria-label="Comment"></textarea><div id="shown" hidden></div>
  <button id="plain-preview">Preview</button> <button id="post">Comment</button>
  <script>
    on('preview', () => { by('shown').textContent = by('text').value; by('shown').hidden = false; by('text').hidden = true })
    on('write', () => { by('shown').hidden = true; by('text').hidden = false })
    on('post', () => post(textOf(by('text'))))
  </script>`

const CHAT = `<h2>General</h2><div id="text" contenteditable role="textbox" aria-label="Message" ${BOX}></div>
  <div role="toolbar"><button id="emoji" aria-haspopup="dialog">Emoji</button><button id="bold" aria-pressed="false">Bold</button><button id="attach">Attach</button><button id="post">Send</button></div>
  <script>on('post', () => { post(textOf(by('text'))); by('text').textContent = '' })</script>`

/** The box opens with a click and goes when it is sent. */
const COMMENT = `<h2>Comments</h2><p>First</p><button id="open">Reply</button><div id="place"></div><button id="like">Like</button>
  <script>
    on('open', () => {
      by('place').innerHTML = '<textarea id="text" aria-label="Your comment"></textarea><button id="cancel">Cancel</button><button id="post">Post</button>'
      on('cancel', () => { by('place').innerHTML = '' })
      on('post', () => { post(textOf(by('text'))); by('place').innerHTML = '' })
    })
  </script>`

const DIALOG = `<h1>Feed</h1><button id="open">New post</button>
  <div id="dialog" role="dialog" aria-labelledby="name" hidden>
    <button id="close" aria-label="Close">x</button><h2 id="name">Create a post</h2>
    <input id="subject" aria-label="Title" value="A title"><select id="audience" aria-label="Audience"><option>Everyone</option><option>Friends</option></select>
    <label><input id="notify" type="checkbox" checked> Notify</label><label><input id="pin" type="checkbox"> Pin</label>
    <div id="text" contenteditable aria-label="Text" ${BOX}></div><button id="post">Post</button>
  </div>
  <script>
    on('open', () => { by('dialog').hidden = false })
    on('close', () => { by('dialog').hidden = true })
    on('post', () => post(textOf(by('text'))))
  </script>`

const TOPIC = `<h1>New topic</h1><input id="subject" aria-label="Title">
  <button id="category" aria-haspopup="listbox" aria-expanded="false">Category</button>
  <div role="listbox" id="list"><div id="option" role="option">Help</div><div role="option">News</div></div>
  <textarea id="text" aria-label="Text"></textarea><button id="post">Create topic</button>
  <script>on('option', () => { by('category').textContent = 'Help' }); on('post', () => post(textOf(by('text'))))</script>`

/** The text gets into the field that is sent when the form is submitted, with tags. */
const CLASSIC = `<form method="post" action="/posted"><input type="hidden" name="topic" value="7"><textarea name="message" style="display:none"></textarea>
    <div role="toolbar"><button type="button" id="bold">Bold</button></div>
    <div id="text" contenteditable aria-label="Message" ${BOX}></div><button type="button" id="preview">Preview</button><button id="post">Post reply</button></form>
  <script>document.querySelector('form').addEventListener('submit', () => { document.querySelector('textarea').value = '<p>[b]' + by('text').innerHTML + '[/b]</p>' })</script>`

const REQUEST = `<form method="post" action="/posted"><input name="title" value="Hello" aria-label="Title"><textarea id="text" name="message" aria-label="Message"></textarea>
    <button id="post" type="button" onclick="this.form.requestSubmit()">Send</button><button id="named" type="button" onclick="this.form.requestSubmit(document.getElementById('real'))">Send by name</button>
    <button id="real" name="action" value="real">Real</button><button id="clear" type="button">Clear</button></form>`

const DIV = `<h2>Status</h2><textarea id="text" aria-label="Status"></textarea><div id="post" style="width:80px;height:30px;cursor:default">Share</div><p id="words">Some words</p>
  <script>on('post', () => post(textOf(by('text'))))</script>`

const SPLIT = `<h2>Review</h2><textarea id="text" aria-label="Review"></textarea>
  <button id="post">Comment</button><button id="more" aria-haspopup="menu" aria-expanded="false">v</button>
  <div role="menu" id="menu"><div id="item" role="menuitem" tabindex="0">Comment and close</div><div id="toggle" role="menuitemcheckbox" aria-checked="false" tabindex="0">Notify others</div></div>
  <script>on('post', () => post(textOf(by('text')))); on('item', () => post(textOf(by('text'))))</script>`

const LINK = `<h2>Guest book</h2><textarea id="text" aria-label="Entry"></textarea><a id="post" href="#">Sign</a>
  <a id="script" href="javascript:void post(by('text').value)">Sign too</a> <a id="away" href="/threads">Threads</a> <a id="button" role="button" href="/threads">Leave</a>
  <script>on('post', () => post(textOf(by('text'))))</script>`

/** Each button takes the field away and sends in its own way. The site has another name on the same port. */
const LEAVING = `<h2>Note</h2><div id="box"><textarea id="text" aria-label="Note"></textarea>
    <button id="own">Send</button><button id="beacon">Count</button><button id="foreign">Tell another site</button></div><button id="next">Next</button>
  <script>
    const leave = (send) => () => { const text = by('text').value; by('box').remove(); send(text) }
    on('own', leave(post))
    on('beacon', leave((text) => navigator.sendBeacon('/sent', text)))
    on('foreign', leave((text) => fetch(location.origin.replace('127.0.0.1', 'localhost') + '/sent', { method: 'POST', mode: 'no-cors', body: text })))
  </script>`

/** Places in which a text is written that a script sends, by the shapes that sites give them. */
export const COMPOSER_PAGES: Record<string, { title: string; body: string }> = Object.fromEntries(
  Object.entries({ forum: FORUM, markdown: MARKDOWN, chat: CHAT, comment: COMMENT, dialog: DIALOG, topic: TOPIC, classic: CLASSIC, request: REQUEST, div: DIV, split: SPLIT, link: LINK, leaving: LEAVING }).map(
    ([name, body]) => [`/composers/${name}`, { title: name, body: SCRIPT + body }],
  ),
)
