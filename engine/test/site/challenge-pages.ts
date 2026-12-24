/** What a page shows of each challenge that needs no other host. */
const SIGNS: Record<string, { title?: string; body: string }> = {
  title: { title: 'Just a moment...', body: '<p>Checking</p>' },
  script: { body: '<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>' },
  form: { body: '<form id="challenge-form">Checking</form>' },
  recaptcha: { body: '<iframe src="/recaptcha/api2/bframe" style="width:400px;height:580px"></iframe>' },
  perimeterx: { body: '<div id="px-captcha" style="width:300px;height:100px">Press and hold</div>' },
  blocked: { body: '<p>You have been Blocked by\nnetwork security.</p>' },
  generic: { body: '<p>Verify you are human</p>' },
}

const CLEAR: Record<string, string> = {
  // The page stays and only the sign goes.
  script: `document.title = 'Cleared'; document.getElementById('sign').remove()`,
  page: `location.replace('/challenge?sign=none')`,
  form: `document.getElementById('pass').requestSubmit()`,
}

/** The body names every event of the mouse and the keyboard that reaches the page. */
export function challengePage(query: URLSearchParams): { title: string; body: string } {
  const sign = query.get('sign') ?? 'title'
  if (sign === 'none') return { title: 'Cleared', body: '<p>Welcome</p>' }
  const { title = 'Check', body } = SIGNS[sign] ?? { body: '' }
  const ms = query.get('ms')
  // Such a text counts only on a page without fields.
  const field = sign === 'blocked' || sign === 'generic' ? '' : '<input id="field" aria-label="Field">'
  return {
    title,
    body: `<div id="sign">${body}</div><form id="pass" method="post" action="/challenge"></form>
      <p><button id="button">Button</button> ${field}</p>
      <script>
        for (const type of ['mousedown', 'mousemove', 'wheel', 'keydown', 'input', 'scroll']) {
          addEventListener(type, (event) => { document.body.dataset.touched = [document.body.dataset.touched ?? '', type + (event.isTrusted ? '' : ' of a script')].join(' ').trim() }, true)
        }
        window.clearSign = () => { ${CLEAR[query.get('by') ?? 'script'] ?? ''} }
        ${ms === null ? '' : `setTimeout(clearSign, ${Number(ms)})`}
      </script>`,
  }
}

const ARTICLE = 'A long article about a site that asks: are you a robot? Verify you are human, it says. '.repeat(20)

/** Ordinary pages that have something of a challenge on them. */
export const CHALLENGE_PAGES: Record<string, { title: string; body: string }> = {
  '/challenge/ordinary': {
    title: 'Sign up',
    body: `<p>${ARTICLE}</p>
      <iframe src="/recaptcha/api2/anchor?size=invisible" style="width:256px;height:60px"></iframe>
      <iframe src="/recaptcha/api2/anchor" style="width:304px;height:178px"></iframe>
      <div style="visibility:hidden"><iframe src="/recaptcha/api2/bframe" style="width:400px;height:580px"></iframe></div>
      <iframe src="/recaptcha/api2/bframe" style="width:80px;height:80px"></iframe>
      <iframe srcdoc="<iframe src='/recaptcha/api2/bframe' style='width:400px;height:580px'></iframe>" style="visibility:hidden;width:500px;height:600px"></iframe>
      <div id="px-captcha" style="display:none">Press and hold</div>`,
  },
  '/challenge/jsd': {
    title: 'Home',
    body: '<p>Home</p><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
  },
  // A button that leads to a challenge.
  '/challenge/door': {
    title: 'Door',
    body: `<form method="get" action="/challenge"><input type="hidden" name="sign" value="title"><button id="go" type="button" onclick="location.href = '/challenge?sign=title'">Go</button></form>
      <button id="soon" onclick="location.href = '/challenge?sign=title&by=form&ms=1200'">Soon</button>`,
  },
  '/recaptcha/api2/bframe': { title: 'Grid', body: '<p>Grid</p>' },
  '/recaptcha/api2/anchor': { title: 'Box', body: '<p>Box</p>' },
}
