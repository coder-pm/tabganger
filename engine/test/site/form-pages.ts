/** Three fields with a secret, each known by another sign, and one without. */
const SECRET_FIELDS = `<p><label for="pass">Password</label> <input id="pass" type="password" name="pw"></p>
  <p><label for="code">Code</label> <input id="code" name="n1" autocomplete="one-time-code"></p>
  <p><label for="cvv">Check digits</label> <input id="cvv" name="card_cvv"></p>
  <p><label for="plain">Plain</label> <input id="plain" name="plain"></p>`

/** Keeps the events of the page as JSON in an element that shows nothing. */
const RECORDER = `<script type="application/json" id="events">[]</script><script>
  const events = []
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'wheel', 'keydown', 'input', 'change']) {
    addEventListener(type, (event) => {
      const { isTrusted, timeStamp, clientX, clientY, key, shiftKey, target } = event
      events.push({ type, isTrusted, timeStamp, x: clientX, y: clientY, key, shiftKey, target: target.id })
      document.getElementById('events').textContent = JSON.stringify(events)
    }, { capture: true, passive: true })
  }
</script>`

const FORM = `<h1>Form</h1>
  <form id="form" method="post" action="/posted">
    <p><a id="link" href="#linked">A link</a></p>
    <p><label for="name">Name</label> <input id="name" name="name"></p>
    <p><label for="amount">Amount</label> <input id="amount" name="amount" type="number"></p>
    <p><label for="day">Day</label> <input id="day" name="day" type="date"></p>
    <p><label for="fixed">Fixed</label> <input id="fixed" name="fixed" value="stays" readonly></p>
    <p><label for="notes">Notes</label> <textarea id="notes" name="notes"></textarea></p>
    <div id="editable" contenteditable aria-label="Editable" role="textbox" style="min-height:20px;border:1px solid"></div>
    <p><label><input id="agree" type="checkbox"> Agree</label></p>
    <p><label><input id="red" type="radio" name="colour"> Red</label> <label><input id="blue" type="radio" name="colour"> Blue</label></p>
    <p><label for="size">Size</label> <select id="size" name="size"><option value="s">Small</option><option value="m">Medium</option><option value="l" disabled>Large</option></select></p>
    <p><label for="volume">Volume</label> <input id="volume" type="range" min="0" max="10" value="5"></p>
    <p><button id="disabled" type="button" disabled>Disabled</button></p>
    <p style="position:relative"><button id="covered" type="button">Covered</button><span id="cover" style="position:absolute;inset:0;background:#ccc"></span></p>
    <p><button id="start" type="button">Start</button> <span id="place"></span> <button id="soon" type="button" style="display:none">Soon</button></p>
    <p><button id="ask" type="button">Ask</button> <button id="open" type="button">Open</button> <a id="report" href="/files/report.txt">Report</a></p>
    <p style="width:100px">See <a id="wrapped" href="#wrapped-link">a link that goes over several lines</a></p>
  </form>
  <script>
    const by = (id) => document.getElementById(id)
    by('start').addEventListener('click', () => setTimeout(() => {
      by('soon').style.display = ''
      by('place').innerHTML = '<button id="late" type="button">Late</button>'
    }, 400))
    by('ask').addEventListener('click', () => { by('ask').title = String(confirm('Sure? ' + 'x'.repeat(600))) })
    by('open').addEventListener('click', () => { open('/slow?ms=300') })
  </script>`

const BOX = 'style="min-height:20px;border:1px solid"'

/** Places to write in, as sites build them. */
const EDITORS = `<h1>Editors</h1>
  <div id="paragraphs" contenteditable role="textbox" aria-label="Paragraphs" ${BOX}><p>One&nbsp;two</p><p><br></p><p>three<br></p></div>
  <p>Before</p>
  <div id="empty" contenteditable data-testid="empty-editor" ${BOX}></div>
  <p>Between</p>
  <div id="plain" contenteditable ${BOX}>Some <b>bold</b> text<br>and more</div>
  <div id="host"></div>
  <div id="slate" contenteditable role="textbox" aria-label="Slate" ${BOX}><div><span contenteditable="false" style="user-select:none;pointer-events:none">Write a reply</span><span>&#xfeff;<br></span></div></div>
  <div id="tiptap" contenteditable ${BOX}><p data-placeholder="Write something"><br></p></div>
  <button id="icon" data-testid="post-button"><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>
  <p><label for="area">Area</label> <textarea id="area" maxlength="300" required placeholder="At most 300"></textarea></p>
  <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
    '<div id="inside" contenteditable role="textbox" aria-label="Inside" style="min-height:20px;border:1px solid">In the shadow</div><div role="button" tabindex="0">Post</div>'</script>`

const frameWith = (html: string): string => `<iframe width="400" height="80" srcdoc="${html.replaceAll('"', '&quot;')}"></iframe>`

/** Frames whose body is an editor, as older sites have it. The last one is from another site. */
const FRAME_EDITORS = `<h1>Frame editors</h1>
  <p>Before</p>
  ${frameWith('<!doctype html><body contenteditable aria-label="Paragraphs"><p>One&nbsp;two</p><p><br></p><p>three <a href="/x">link</a></p></body>')}
  <p>Between</p>
  ${frameWith('<!doctype html><body contenteditable id="empty"></body>')}
  ${frameWith('<!doctype html><body contenteditable data-placeholder="Say something">Only text</body>')}
  ${frameWith(`<!doctype html><body id="design"><p>Designed</p><script>document.designMode = 'on'</script></body>`)}
  ${frameWith('<!doctype html><html contenteditable><body id="whole"><p>Whole</p></body></html>')}
  <iframe id="other" width="400" height="80"></iframe>
  <p>After</p>
  <script>document.getElementById('other').src = 'http://localhost:' + location.port + '/frame-editors/other'</script>`

/** The text gets into the field that is sent when the form is submitted. */
const FRAME_EDITOR_FORM = `<form method="post" action="/posted">
    <textarea name="message" style="display:none"></textarea>
    ${frameWith('<!doctype html><body contenteditable></body>')}
    <button>Post reply</button>
  </form>
  <script>document.querySelector('form').addEventListener('submit', () => {
    document.querySelector('textarea').value = document.querySelector('iframe').contentDocument.body.innerText
  })</script>`

const THREADS = `<h1>Threads</h1><table>
  <tr><td><a href="/threads/1?page=2#last">First</a></td><td><time datetime="2026-12-24T15:15:00+01:00">now</time></td></tr>
  <tr><td><a href="/threads/2">Second</a></td><td title="Dec 21, 2026 3:15 PM UTC"><span>3d</span></td></tr>
  <tr><td><a href="/threads/3">Third</a></td><td><span data-time="1700000000">old</span></td></tr>
  <tr title="Page 2026"><td><a href="/threads/4" title="24 grudnia 2026 15:15">Fourth</a></td><td>none</td></tr>
</table>`

/** The bodies of the pages for reading and acting, by their paths. */
export const FORM_PAGES: Record<string, { title: string; body: string }> = {
  '/form': { title: 'Form', body: FORM + RECORDER },
  '/editors': { title: 'Editors', body: EDITORS },
  '/frame-editors': { title: 'Frame editors', body: FRAME_EDITORS },
  '/frame-editors/other': { title: 'Other', body: '<body contenteditable id="other"><p>Elsewhere</p>' },
  '/frame-editors/form': { title: 'Reply', body: FRAME_EDITOR_FORM },
  '/threads': { title: 'Threads', body: THREADS },
  '/secrets': {
    title: 'Secrets',
    body: `${SECRET_FIELDS}
      <p><label><input type="checkbox" id="box"> Use code <input id="inner" name="otp" aria-label="Inner"></label></p>
      <iframe src="/secrets/frame"></iframe>
      <div id="host"></div>
      <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(SECRET_FIELDS)}</script>`,
  },
  '/secrets/frame': { title: 'Frame', body: SECRET_FIELDS },
  // Its password box takes no clicks, so the snapshot shows it without a ref.
  '/secrets/unmatched': {
    title: 'Unmatched',
    body: `<input id="pass" type="password" style="pointer-events:none"><input id="plain" aria-label="Plain">`,
  },
  '/upload': {
    title: 'Upload',
    body: `<form method="post" action="/uploaded" enctype="multipart/form-data"><input id="file" type="file" name="file"><button id="send">Send</button></form>
      <input id="text" aria-label="Text">`,
  },
}
