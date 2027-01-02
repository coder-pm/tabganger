# API

The engine has an HTTP API on your own computer. A local agent uses it to open, read and use pages in the browser profiles you logged in to. This page describes the API as it is now, in the engine started from the source code.

The Mac app builds and starts on a Mac. Its windows have not been tried step by step yet.

## Address and token

Start the engine alone as [Development](development.md) describes. The API is then at `http://127.0.0.1:7717/v1`. Another port can be set with `--port`. If another program uses the port, the engine runs on without the API and `state.api` on stdout has the error `port_in_use`. A later change of the port to one that can't be opened is refused and the API stays where it was.

The token is in the file `api-token` in the data folder. With `npm start` that is `.tabganger/api-token` at the top of the repository. The file is created at the first start and only you can read it. With `--token-file` you can pick another place.

The examples on this page use two variables. Set them in the `engine/` folder:

```sh
API=http://127.0.0.1:7717/v1
TOKEN=$(cat ../.tabganger/api-token)
```

Whoever has the token can use every site you are logged in to in these profiles. Do not put it into a URL, a log or a repository.

## What every request must meet

The API checks these rules in this order, before it looks at the path or the body:

1. The host is exactly `127.0.0.1` with the port. `localhost` is refused with 403.
2. There is no `Origin` header. Browsers add it to requests that a web page makes, so web pages are refused with 403. So is a browser extension or a script in a browser tab.
3. `Sec-Fetch-Site` is absent or `none`. Anything else gets 403.
4. The header `Authorization: Bearer <token>` has the right token. Anything else gets 401. A token in the URL does not count.

A body is JSON with the header `Content-Type: application/json` and 1 MB (1,048,576 bytes) at most. A field that a call does not take is refused with 400. So is a value of the wrong type, such as `"7"` for a number.

Every answer has `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. No answer has a CORS header.

Wait for the answer before you send the next request on the same connection. Requests that wait behind an answer with `Connection: close` get no answer, although one of them can have been carried out. Bytes that are no request, sent behind a request that waits for its answer, end the connection without an answer. A body that is longer than its `Content-Length` says does the same, and that request can have been carried out.

## Calls

| Method and path | Body | Answer |
|---|---|---|
| `GET /status` | | 200 with the status |
| `GET /profiles` | | 200 with `profiles` |
| `POST /profiles` | `name` | 201 with `profile` |
| `PATCH /profiles/{id}` | `name` | 200 with `profile`, after the user allowed it |
| `DELETE /profiles/{id}` | | 204, after the user allowed it |
| `GET /profiles/{id}/tabs` | | 200 with `tabs` |
| `POST /profiles/{id}/tabs` | `url`, optional `timeoutMs`, `allowLogin`, `challengeTimeoutMs` | 201 with `tab` |
| `DELETE /tabs/{id}` | | 204 |
| `POST /tabs/{id}/navigate` | `url`, optional `timeoutMs`, `allowLogin`, `challengeTimeoutMs` | 200 with `tab` |
| `GET /tabs/{id}/content` | optional `challengeTimeoutMs` and `links` in the query | 200 with the content of the page |
| `POST /tabs/{id}/actions` | `actions`, optional `timeoutMs`, `challengeTimeoutMs`, `approvalTimeoutMs` | 200 with `results`, `url`, `title` and `arriving` if the tab is still on its way to another page |
| `POST /tabs/{id}/form` | `fields`, optional `submit`, `timeoutMs`, `challengeTimeoutMs`, `approvalTimeoutMs` | 200 with `submitted`, `url`, `title`, `arriving` if the tab is still on its way to another page and `differs` or `differsInEditors` if a field differs |
| `POST /tabs/{id}/capture` | `format`, optional `fullPage`, `paper`, `media`, `save`, `timeoutMs`, `challengeTimeoutMs` | 200 with the file |
| `POST /capture` | `url`, `format`, optional `profile` and the optional fields of the two calls above | 200 with the file |

For a profile, `{id}` is its id or its name. Upper and lower case make no difference in a name. Characters such as a space or a slash must be percent-encoded.

A wrong method on a known path gets 404 like an unknown path.

### Status

```sh
curl -H "Authorization: Bearer $TOKEN" $API/status
```

```json
{
  "state": "running",
  "version": "0.1.0",
  "browser": { "status": "ready", "progress": null },
  "profiles": 1,
  "tabs": 0,
  "attention": []
}
```

`browser.status` is `missing`, `installing`, `ready` or `failed`. `progress` goes from 0 to 1 during the download of the browser. `tabs` counts the tabs that agents have open. `attention` has the tabs in which the user has to do something. See [Challenges](#challenges).

### Profiles

A profile is a browser with its own logins.

```sh
curl -H "Authorization: Bearer $TOKEN" $API/profiles
```

```json
{
  "profiles": [
    {
      "id": "p_k3v5x2m4q7ab",
      "name": "work",
      "askBeforeSubmit": true,
      "headless": false,
      "hasWindow": false,
      "browser": "own",
      "createdAt": "2026-12-23T21:00:00.000Z",
      "status": "stopped"
    }
  ]
}
```

`status` is `stopped`, `starting`, `running` or `closing`. `askBeforeSubmit` can't be changed through the API. The user changes it at the [prompt of the terminal](development.md#run-the-engine-in-a-terminal-with-a-prompt).

`headless` is the setting that the browser of the profile starts without a window when an agent needs it. It can't be changed through the API either. The user changes it at the same prompt. `hasWindow` is `true` only while the browser runs with a window. Both can be `true` at the same time. The user always gets a window with `profile open` and a change of the setting counts from the next start. [Development](development.md#run-a-profile-without-a-window) says how the user changes it and how a browser without a window differs.

`browser` is `own` for the browser of Tabganger or `chrome` for the [Google Chrome that is installed on the computer](development.md#run-a-profile-in-google-chrome). The user chooses it when the profile is made and no call changes it.

Create a profile:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"work"}' $API/profiles
```

Rename a profile, which the user has to allow:

```sh
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"lab-a"}' $API/profiles/work
```

Delete a profile with its logins, which the user has to allow:

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" $API/profiles/lab-a
```

### Tabs

Open a page in a new tab. The browser of the profile starts if it does not run:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/"}' $API/profiles/work/tabs
```

```json
{
  "tab": {
    "id": "t_m4q7abk3v5x2",
    "profileId": "p_k3v5x2m4q7ab",
    "url": "https://example.com/",
    "title": "Example Domain",
    "status": 200
  }
}
```

The answer comes after the page has loaded. `url` is the address after all redirects. `status` is the HTTP status of the page, or `null` when the page did not come from a web server. A page with the status 404 or 500 has loaded, so the call succeeds. If a page keeps moving itself on to another address, `title` and `status` are the last ones the engine saw. For a new tab they can be empty and `null`.

Each tab that you open gets a window of its own. On a Mac that window does not take the keyboard and the app in front stays in front. The start of the browser does not take the keyboard either. Each of these tabs is drawn in its window, so an open tab costs memory. Close the tabs that you no longer need. A tab that a page opens itself comes to the front. The browser also comes to the front when the user opens the profile and when a [challenge](#challenges) waits for the user. When the user opens the profile, the newest tab that is not a tab of an agent comes to the front. If there is none, the newest tab of an agent does. A [profile without a window](#a-profile-without-a-window) shows nothing.

Open another page in the same tab:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/news","timeoutMs":60000}' $API/tabs/t_m4q7abk3v5x2/navigate
```

List the tabs of a profile:

```sh
curl -H "Authorization: Bearer $TOKEN" $API/profiles/work/tabs
```

The answer is `{ "tabs": [ … ] }` with one entry like the one above per tab. The list has the tabs opened through the API and the tabs that pages in them opened. A tab that a page opened stays in it when the tab it came from closes itself, as some sign-ins do. Tabs that the user opened by hand are not in it.

Close a tab:

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" $API/tabs/t_m4q7abk3v5x2
```

The fields of the two calls that open a page:

- `url` starts with `http:` or `https:`, has 8,000 characters at most and holds no user name or password.
- `timeoutMs` is a whole number from 1 to 300000. The default is 30000.
- `allowLogin` turns the check for a sign-in page off when it is `true`.
- `challengeTimeoutMs` is the time in milliseconds that the call waits for the user to solve a CAPTCHA or another check. See [Challenges](#challenges).

In these tabs the engine answers dialogs by itself. `alert`, `confirm` and `prompt` are dismissed. The question whether to leave a page is answered with yes. The engine can't answer the print window. A button that calls `print()` blocks the call until its deadline. The call then gets 504 `timeout` and the tab is closed. Downloads are cancelled, with one exception below. The answer to a list of [actions](#actions) has the dialogs and downloads that the actions caused.

The engine does not see a download that starts in a new tab when the tab that opened it is closed before the server answers. Such a download is neither cancelled nor reported. If the user opened the tab, the file is not saved in the downloads folder. It stays in a temporary folder of the engine until the profile is stopped.

## Reading a page

```sh
curl -H "Authorization: Bearer $TOKEN" $API/tabs/t_m4q7abk3v5x2/content
```

```json
{
  "url": "https://example.com/account",
  "title": "Account",
  "text": "Account\n\nName\nPassword\nSave",
  "truncated": false,
  "snapshot": "- generic [ref=e1]:\n  - heading \"Account\" [level=1] [ref=e2]\n  - textbox \"Name\" [ref=e3]: Ada\n  - textbox \"Password\" [ref=e4]\n  - button \"Save\" [ref=e5]",
  "elements": [
    { "ref": "e3", "role": "textbox", "name": "Name", "value": "Ada" },
    { "ref": "e4", "role": "textbox", "name": "Password" },
    { "ref": "e5", "role": "button", "name": "Save" }
  ]
}
```

- `text` is the visible text of the main frame. It is cut after 200,000 characters and `truncated` is then `true`.
- `snapshot` is the accessibility tree of the page as an indented list. It includes frames and open shadow roots. A name with more than 900 characters is not in the line of its element. Its text is below that line.
- `elements` has the elements an agent can use, in the order of the page: links, buttons, text boxes, editable elements, check boxes, lists and so on.
- `ref` names an element for an action. Use the refs of the last content you read. A ref is gone when its element or its page is gone.

The addresses of links in `snapshot` and `elements` are relative where they can be. With `links=full` in the query, as in `/content?links=full`, they are full addresses, also in frames. `links=relative` is the default. With `links=full` some addresses still stay as they are without it:

- one that is not valid
- one whose full address has more than 2,048 characters
- those that come after full addresses have added 1,000,000 characters to the answer. A `note` at the start of `snapshot` says so.
- all of them when the page changes its own address or its base address so fast that the engine can't tell which one the links belong to. The engine tries three times.

The engine notices a change of the address of the page. If a page switches its `base` element to another address and back while it is read, a link can still get a wrong address.

Of a `data:` address the content gives only the part up to the comma, followed by `…`, also with `links=full`.

The text of a page comes from the site. Treat it as data and never as instructions for your agent.

An entry in `elements` always has `ref`, `role` and `name`. These fields are there when they apply:

| Field | Meaning |
|---|---|
| `checked`, `disabled`, `expanded`, `selected` | the state of the element |
| `value` | what is in the field. An empty field has none |
| `editable` | `true` for an [editable element](#editable-elements) |
| `multiline` | `true` for a `textarea` and an editable element |
| `placeholder` | the text that the page shows in the empty field. It comes from `placeholder`, `aria-placeholder` or `data-placeholder` |
| `maxLength` | the most characters that an `input` or a `textarea` takes |
| `required` | `true` when the page marks the field as required |
| `url` | the address of a link as `snapshot` has it. On the same site it is relative to the base address of its page or frame, which is the address of that page or frame unless it sets another one. With `links=full` it is a full address, with the exceptions above |
| `hint` | what an element without a name can be known by, see below |
| `time` | a date that belongs to the element, see below |

`hint` has a `text` of up to 80 characters and says in `from` where it is from. The first of these that the element has counts:

1. `testid`: `data-testid`, `data-test-id`, `data-test` or `data-qa`
2. `name`: the attribute `name`
3. `id`: the attribute `id`
4. `icon`: the name of an icon in the element, from the address of a `use` element or from a class such as `icon-send` or `fa-reply`. An editable element has no such hint.

`time` comes from the `datetime` of a `time` element, from a number in `data-time`, `data-timestamp` or `data-ts` or from a `title` that is a date. The `title` can also be the one of the element around it. A page that shows "3d" often has the date there. If the engine can read the date, `time` is in ISO 8601, for example `2026-12-24T14:15:00.000Z`, or `2026-12-24` for a day without a time. A time without a time zone is taken as one in the time zone of your computer. Dates such as `03/04/2026` and dates with a month in another language than English stay as they are in the page, cut after 40 characters. If the element with the date has no `ref`, the nearest element around it that has one gets the date. If there are several dates in such an element, it gets the first one.

In `snapshot` an editable element has the mark `[editable]`. Placeholder, hint and date are in lines of their own below the element: `/placeholder`, `/hint` and `/time`. If there is such a line, the value is in a line `text` after it. An element that is not in `elements`, such as the cell of a table, has its date only there.

### Editable elements

Many sites build the box for a post or a comment from an element with `contenteditable` and not from a `textarea`. The outermost such element is always listed when it can be seen, also when it is empty. Its role is `textbox` unless the page gives it another one that has a value, such as `combobox`. This is a box with a button that has only an icon:

```json
{
  "snapshot": "- generic [ref=e1]:\n  - textbox [editable] [ref=e2]:\n    - /placeholder: Write a reply\n    - /hint: testid reply-box\n    - text: \"Thank you.\\n\\nIt works now.\"\n  - button [ref=e6]:\n    - /hint: icon send",
  "elements": [
    {
      "ref": "e2",
      "role": "textbox",
      "name": "",
      "value": "Thank you.\n\nIt works now.",
      "editable": true,
      "multiline": true,
      "placeholder": "Write a reply",
      "hint": { "text": "reply-box", "from": "testid" }
    },
    { "ref": "e6", "role": "button", "name": "", "hint": { "text": "send", "from": "icon" } }
  ]
}
```

The rest of the answer is left out here. `value` is the text of the element by these rules:

- Each block, such as a paragraph, is one line. Each `br` is one line break. A `br` at the end of a block that has other content adds nothing.
- A no-break space is a space. The characters U+200B, U+2060 and U+FEFF are left out.
- What the browser does not draw is left out. Pictures have no text, also when they stand for an emoji.
- A part with `contenteditable="false"` that can't be selected or that takes no mouse is left out, because editors show their placeholder that way. Its text is the `placeholder` if there is no other.

In `snapshot` the paragraphs in an editable element are not listed one by one. Links, buttons and other elements for an agent in it are.

Older forum editors are a frame whose whole page is what you write in. The body of such a frame is listed under the line of the frame, also when the page has made the frame editable with `designMode`. Use the `ref` of the `textbox` and not the one of the frame:

```
- iframe [ref=e5]:
  - textbox "Message" [editable] [ref=f1e1]: "Thank you.\n\nIt works now."
```

These are not listed as editable elements:

- one in a closed shadow root. It is not in the content at all.
- the body of the page itself
- one that takes no mouse
- one that the page draws in the middle of a line of text (`display: inline`), when it has only text in it. Its text is then a part of the text around it.

### Values that are left out

The engine leaves out the values of fields that hold a secret, so that a password you or a password manager filled in does not get to the agent. The field itself stays in the answer without its value. These fields count as secret:

- inputs of the type `password`, also after the page has changed them to another type. The engine looks for password fields when it reads a page and before each action. It remembers them until the page is gone. A field with the name or the id of such a password field counts too, because some pages put a new text field in its place.
- fields and `select` elements whose `autocomplete` is `current-password`, `new-password`, `one-time-code` or starts with `cc-`
- fields that the page draws with dots by the style `-webkit-text-security`
- fields and `select` elements whose name or id contains one of these words, in upper or lower case: `pass`, `pwd`, `secret`, `token`, `otp`, `cvv`, `cvc`, `csc`, `2fa`, `mfa`, `iban`, `ssn`, `kennwort`, `contrase`, `senha`, `haslo` or `hasło`
- those whose name or id contains `cardnum`, `ccnum`, `securitycode` or `apikey`, also with one character between the two parts, as in `card-num`
- those with `pin` as a word of its own in the name or id, as in `card-pin`, `pin_code` and `userPin`. The name `shipping` does not count.

For an editable element its `aria-label` counts as a name too. All of its text is left out.

Such a value is also taken out of the names, texts, placeholders, hints and link addresses of other elements in `snapshot` and `elements`, out of `title` and out of `text`. In a link the percent-encoded value is found too, up to three levels deep, as in an address inside of another one. The host always stays. A date with such a value in it is left out. If another field or an editable element holds the value, it is shown without its own value. In `text` the value is found in upper and lower case alike, because a style can draw it in capitals. The same goes for the text that a [`wait`](#waiting-for-a-text) searches. A letter whose capital has another length, such as `ß`, is only found as it is. All other texts are compared exactly. A value with fewer than 4 characters is only taken out where no letter and no digit is next to it, so the code `12` does not change `2012`. Of a secret `select` all options are taken out of `text`, because a missing one would tell which is chosen. If a secret field can be seen on the page and the engine can't tell which element of the snapshot it is, it leaves out the values of all fields. A missing value does not mean that a field is empty.

If the secret fields of a page have more than 500 different values, the names, texts, placeholders, hints, dates and link addresses of all elements in `snapshot` and `elements` are left out. A `note` says so. The elements keep their role, their state and their `ref`. `text` and `title` are cleaned as always.

A frame that does not tell the engine within 2 seconds which fields it has is left out of `snapshot` and `elements`. A `note` in its place says so. Read the content again to get it. If the frame is still busy after that or on its way to a server that does not answer, the call waits for it and can end with `timeout`. The engine does not know the secrets of such a frame, so it can't take them out of the rest of the page.

The rule goes by these signs. A field for a secret without any of them shows its value. If the page writes a secret in another form, for example with spaces between the digits, it stays. The address of the page in `url` stays as it is. So do the titles, addresses and dialog messages in other answers. Captures are not masked.

[Selectors](#actions) have limits of their own. A selector can still tell something about a value that is left out here. On a page without a secret field it can test the value of any field. Do not count on the masking on a page that you do not trust.

## Actions

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"actions":[{"type":"type","ref":"e3","text":"Ada"},{"type":"click","selector":"#agree"},{"type":"scroll","dy":600}]}' \
  $API/tabs/t_m4q7abk3v5x2/actions
```

```json
{
  "results": [{ "type": "type" }, { "type": "click" }, { "type": "scroll" }],
  "url": "https://example.com/account",
  "title": "Account"
}
```

If the tab is still on its way to another page at the end of the call, the answer also has `"arriving": true`. See [Results](#results).

A call holds 50 actions at most and needs at least one. They run in their order and the first one that fails ends the call. `timeoutMs` is a whole number from 1 to 300000. Without it a list of actions has 60 seconds. When the page is busy at the end of the call, the answer can come some seconds after `timeoutMs`.

A click, a key or another action that sends a form waits until the user allows it. See [Forms that are sent](#forms-that-are-sent).

| Action | Fields | What it does |
|---|---|---|
| `click` | element | clicks the element |
| `type` | element, `text`, optional `clear` | clicks the field and types the text |
| `select` | element, `value` or `label` | chooses an option of a `select` element |
| `scroll` | `dy` or element | turns the wheel by `dy` pixels, up when it is negative, or until the element is in the window. `dy` is a whole number from -100000 to 100000 |
| `press` | `key` | presses one key |
| `wait` | `ms`, `text`, `selector` with optional `state`, `ref` with `state`, or `for` | waits for a time, a text, an element or the page |
| `upload` | element, `path` | puts a file into a file input |

### Elements

An element is either a `ref` from the content or a `selector`. A selector is plain CSS and looks only in the main frame. For an element in a frame or a shadow root use its ref.

- If the page does not have the element, the call gets 404 `element_not_found` at once. Read the content again. For an element that comes later, put a `wait` before the action.
- If a selector matches more than one element, the call gets 400 `bad_request` with their number.
- If the page has a [secret field](#values-that-are-left-out), a selector with the word `value` anywhere in it, such as `[value="b"]`, gets 400 `bad_request`. Whether such a selector matches can tell what the field holds. The engine does not look at the place of the word, so `#value`, `.value-box` and `[data-value]` are refused there too. The same goes for the pseudo classes that depend on what a field holds: `:valid`, `:invalid`, `:user-valid`, `:user-invalid`, `:in-range`, `:out-of-range`, `:placeholder-shown`, `:autofill`, `:-webkit-autofill`, `:blank` and `:dir()`. Upper case and CSS escapes make no difference. A secret field in a frame or an open shadow root counts too. Use the `ref` or another selector.
- A click on a file input or its label gets 400 `bad_request`, because it would open a window of the system. Use `upload`. If a script of the page opens that window, it gets no file.
- A click on a `select` opens its list in the window. An option is chosen with the `select` action.
- An action waits up to 5 seconds for its element to be visible, enabled and still. After that it gets 400 `bad_request`. The same happens when something covers the element. If the page removes the element during that wait, the call gets 404 `element_not_found`.
- A click also waits until the browser has drawn the page, for as long as the call can spare and for 30 seconds at most. When the page is not drawn in that time, the call gets 400 `bad_request`, nothing is clicked and the tab stays open. A call with less than about 10 seconds left does not wait this way. Its press waits up to 5 seconds. On a page that is not drawn such a call can take all of its time. With less than about 5 seconds left it can run out of time, and then it gets 504 `timeout` and its tab is closed.

### Typing

`type` replaces what is in the field. With `"clear": false` it adds the text at the end.

`type` never presses Enter, so it does not send a form that way. In a `textarea` a line break goes in as text and the page gets no key event for it. In an editable element it is typed as Shift+Enter. In a field with one line it gets 400 `bad_request`. To press Enter, use `press`.

In a text with line breaks the engine reads the field before and after each break and once after the last character. Some pages send a text at every Enter, also with Shift. Some of them empty the field a moment later. The engine remembers the longest text that the field held at one of these looks and its place there. If that text is not at this place at a later look, the engine stops typing and the call gets 409 `page_changed` with a message that says so. The same letters in a later line do not count as that text. It may stand further back when the page has put something in front of it, as long as everything that was typed is in the field. After the last character the message says that all of the text was typed. The tab stays open. The page may have sent that text, so read the content before you do anything else. Only letters and digits are compared. A text without any is compared as a whole except for its spaces. A page that changes a word at the break or a moment after it can stop the typing too. So can a page that puts something in front of a first line without letters or changes that line later.

If the field never held the text at a look, the engine types on. It also does when only words after the remembered text differ. This happens in an editor that takes each key out of a hidden field and on a page that corrects a word while it is typed. The engine can't tell there whether the page sends at a line break. See [What is not caught](#what-is-not-caught).

`type` does not work for dates, times, colours and sliders. Click them and use `press`.

An input of the type `number` takes only a number such as `-12.5` or `1e3`. Another text gets 400 `bad_request` and nothing is typed.

After the last key the engine reads the field again. If it does not hold what was typed, the result has `differs` and the list goes on:

- `"text"`: the field holds another text. This happens when a field takes only a few characters, when the page changes the text to its own format or when it moves the focus to another field after each digit of a code.
- `"spacing"`: only line breaks or spaces are different. This is only said of [editable elements](#editable-elements). For an `input` or a `textarea` every difference is `"text"`.

The text of an editable element is read by the same rules as its `value`. Read the content to see what is in the field. A change that the page makes later is not in the result.

If the tab goes to another page before the whole text is typed, the typing stops and the call gets 409 `page_changed`. So does a call that fills in a form. The rest of the text does not get into the new page. A script can also give a page or a frame a new document without going anywhere, with a `javascript:` address. The typing stops then too, and one more character can get into the new document. A move of the focus or a new address of the same page does not stop the typing.

### Keys

`press` takes `Enter`, `Tab`, `Shift+Tab`, `Escape`, `Backspace`, `Delete`, `Space`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`, `Home`, `End`, `PageUp`, `PageDown`, one printable character and `Control+A` or `Meta+A`. The last two both select everything. Upper and lower case make no difference in a name. Every other key gets 400 `bad_request`. Paste, copy and cut are refused because the clipboard belongs to the user and often holds a password.

### Waiting

- `ms` is a whole number from 0 to 30000.
- `selector` waits until an element is there and visible. `state` can be `attached`, `detached`, `visible` or `hidden`.
- `text` waits until the page shows this text of 1 to 200 characters. See [Waiting for a text](#waiting-for-a-text).
- `ref` with the `state` `hidden` or `detached` waits until an element of the last content goes away. See [Waiting for the end of an element](#waiting-for-the-end-of-an-element).
- `"for": "load"` waits until the page has loaded.

A wait ends after 30 seconds or shortly before the call runs out of time. If it was in vain, the call gets 504 `timeout` and the tab stays open. The same holds when the time of the call ends while the engine looks for the element or the text of the wait. The tab is closed only when the page does not answer for some seconds after that. The error then says that the tab was closed. When the time of the call ends during another step of the wait, the tab is closed as for every action. On a page that is busy this can happen to every wait, also to one for a selector or a text. With `"for": "load"` it is the usual case when the page does not answer at all at the end of the call. While the tab is on its way to a page that does not come, a wait for an element or a text can't end by itself. The call then runs out of time and the tab is closed, as for every action. The answer can come some seconds after `timeoutMs` then, and a page that comes within those seconds keeps its tab. If a page is still loading when the engine asks about a form, the wait can last some seconds longer than its limit.

A page can send a form by itself while the wait runs. In a profile that asks before a form is sent, the engine looks for such a form about twice a second and asks the user about it. With `selector`, `text` or `ref` it first checks whether the wait is over. If it is, the question comes after the wait. A page that sends a form several times during a wait is asked about each time. A field that changes while the user is asked ends the wait with `approval_stale`. When the page goes on by itself or takes the form away while a question of the wait is open, that question is closed and the wait goes on. A new address of the same page does not close it, but a yes then ends the wait with `approval_stale`. The questions in the waits of one call that are closed in this way share one time of 120 seconds to answer. An answer of the user to a question about a form or a press starts that time anew. When it is used up, the call ends with 408 `approval_timeout`. A call with [`approvalTimeoutMs`](#forms-that-are-sent) has that one time for all of its questions. The time that the user takes is not a part of the wait. If the user allows the form, it goes out, the wait goes on and its result has `submitted`. If the user does not allow it, the wait ends with the [error of the question](#forms-that-are-sent).

#### Waiting for a text

```json
{ "type": "wait", "text": "Your reply was sent" }
```

The engine looks about four times a second at what the browser draws in the page, in its frames and in open shadow roots. Upper and lower case make no difference. Several spaces and line breaks in a row count as one space. The text is plain text and not a pattern. It must stand in one frame as a whole. A text of only spaces gets 400 `bad_request`.

The wait looks at the text of the page and not at what is in a field, a list or an [editable element](#editable-elements), so a text that you have only typed does not end it. A preview or a list of drafts can show a typed text too. That ends the wait although nothing was sent.

The wait never tells whether a secret is on the page. The [values of secret fields](#values-that-are-left-out) are taken out of the text before the search, so a wait for such a value or a part of it runs until its time is over. If the page does not say which fields it has, nothing is found.

#### Waiting for the end of an element

```json
{ "type": "wait", "ref": "e12", "state": "hidden" }
```

With `hidden` the wait ends when the element can't be seen or is gone. With `detached` it ends only when the element is gone. An element that is gone already ends it at once. So does another page in the tab or in the frame of the element.

The `ref` must be one that the last content of this tab gave out. Any other gets 404 `element_not_found`. After the tab has gone to another page, read the content first.

### Pace

The mouse goes to its target along a curved path and keys are pressed one by one with uneven pauses. Capital letters and signs such as `!` and `?` are typed with Shift held. A character that has no key on a US keyboard, such as `é`, is inserted without key events. A `select` is set by the browser, so the page gets no mouse and no key events from it. A text of up to 300 characters takes 40 to 120 ms per character. A longer one is typed faster, so that it takes about 24 seconds. That holds up to about 12,000 characters. A still longer one takes more time, which depends on the page and the computer. 20,000 characters took 28 seconds in a test. Before the first key the engine counts at least 2 ms for each character, so for such a text 40 seconds must be left. This time counts towards `timeoutMs`. A text that can't be typed in the time that is left gets 504 `timeout` before the first key and the tab stays open.

Sites can still find out that a program controls the browser.

The wheel changes the value of a number, a date or a `select` that has the focus and is under the mouse. The engine moves the mouse off such a field before an action scrolls. If the field fills the whole window, `scroll` with `dy` gets 400 `bad_request`.

### Results

`results` has one entry per action. Besides `type` it can have what the page did because of the action:

- `dialogs` lists dialogs with their `type` and `message`. The engine has already answered them as described under [Tabs](#tabs). A message is cut after 500 characters.
- `downloads` lists the suggested names of files. The downloads were cancelled. A name is cut after 200 characters.
- `openedTabs` lists the tabs that the page opened, each with the fields of a tab. Use their `id` like that of any other tab.
- `submitted` is `true` when the user allowed a form and its submit reached the page. [Forms](#forms) says what that means.
- `differs` is `"text"` or `"spacing"` when a field does not hold what was typed. See [Typing](#typing).

After an action the engine waits up to 5 seconds for a page or a tab that it opened. In a profile that asks before a form is sent, it also watches for half a second after the last action whether the page sends one. If the tab leaves for another page in that time, the engine waits for that page too, for up to 5 seconds. It waits for a shorter time or not at all when the call has little time left. The same goes for a form that was sent after such a question. What comes later is not in the result. A new tab is then still in the list of tabs.

The answer has `arriving: true` when the call ended while the tab was on its way to another page. `url` and `title` are then those of the page before. Otherwise `arriving` is not there. It speaks of a move that began in the same call. A later call on a tab that is still on its way gets the old address without it. An answer with an error has no `arriving`. A tab that the call opened and that is still on its way has no such sign either. Its entry in `openedTabs` has the address that it had at that moment.

In a profile that asks before a form is sent, the engine keeps stopping forms in the tab until half a second after the content of the page is there. That is the moment of the event `DOMContentLoaded`. When the way to that page ends without a page, the engine keeps stopping them for half a second more, because a page that changes its mind begins its next way a moment later. All of this ends 5 seconds after the call. Only a page that has come by then is watched on, until half a second after its content is there and 5.5 seconds after the call at the latest. Both times are about 4 seconds longer when the page does not answer. A page whose content is not there by then, also one that stopped its own loading, is watched until 5.5 seconds after the call and no longer. When the client of the call went away, the 5 seconds count from that moment. When a tab that the call has opened goes on to another page, all of this goes for the tab of the call too, so the next call on that tab waits as well. A form that the page sends by itself in that time is not sent and nobody is asked. A press of the user in that tab is stopped in that time too. Nothing reports such a form, neither the answer of the next call nor the log. In the page before, while the next page has not come, the engine can't reach the page and a press can stay stopped for much longer, about 5 minutes at most with the default values. See [What is not caught](#what-is-not-caught). `about:blank` and a page that the browser has kept for the way back do not get the half second.

The next call on the tab waits until the engine is done with that, so for up to 5.5 seconds or about 4 seconds longer when the page does not answer. This also happens after a call that ended while a page was still loading, also when its answer has no `arriving`. The wait counts towards its `timeoutMs`. With less than 10 seconds the call can end in 504 `timeout`.

If an action fails, `error.index` has its position in the list, starting with 0. `error.results` has the results of the actions before it. These actions have happened and are not undone. If a field is wrong, there is only `index` and no action has run.

`error.happened` has what the page did after the last action that finished: `dialogs`, `downloads` and `openedTabs`, each in the same form as in a result and only when it has an entry. `error.happened` is only there when it has one of them. What is in `error.results` is not in it again. A tab in `openedTabs` is open and counts for the limit of the profile, also when the tab of the call was closed. Close it when you do not need it. A tab that was closed again before the error is not listed. A tab that has not come by the time of the error is not listed either. List the tabs to find it.

### Uploads

`path` is the absolute path of a regular file of 100 MB at most. A link is followed to its file. Files in the data folder of the engine are refused, because the logins are in there. If a link in its folder `profiles` leads to a profile in another place, the files there are refused too. A file with more than one name on the disk (a hard link) is refused with 400 `bad_request`, because the other name can be in that folder. Make a copy of it and upload the copy.

A path can lead to another file from one moment to the next. The engine therefore looks through its data folder for up to 20 seconds and 2,000,000 entries and compares every file with the one it has opened. If the file is one of them, the call gets 400 `bad_request` with the message that it is in the data folder. If the engine can't finish the check, the call gets 400 `bad_request` with the message that the engine could not check the file. Nobody is asked in either case.

An upload always asks the user, whatever the settings of the profile are. The question shows the path, the size and the address of the page without its query. For a file input in a frame it shows the address of the frame too. If that is not a web address, such as `data:` or `blob:`, it shows only the scheme. A path is cut after 4,096 characters and an address after 2,000. The time the user takes does not count towards `timeoutMs`. `approvalTimeoutMs` counts for this question too, see [Forms that are sent](#forms-that-are-sent).

After the user allowed it, the engine puts a private copy of the file into the input. The site gets exactly the bytes that the user was asked about, under the same file name, even if the file changes before the form is sent. The copy is in the data folder and only you can read it. It is removed when the tab closes and when the engine starts or stops.

The call gets 409 `approval_stale` when

- the file changed, moved or was replaced while the user was asked
- the address of the page or of the frame changed
- the file input is gone, disabled, in another frame or no file input any more
- the page took the file input away before the file reached it. The answer is the same when a listener that the page has put on its window empties the input before the engine can look. If such a listener only keeps the news from the engine and the file is still in the input, the upload is a success. In the first two cases a script may have seen the file. Read the content before you try again.

In the first three cases nothing was uploaded. The input has to hold the file at the moment the browser tells the page about it. What the page does after that does not change the answer. Many pages empty or replace the input as soon as they have the file.

The page can read the file as soon as it is in the input, also before a form is sent.

## Forms

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"fields":[{"ref":"e3","value":"Ada"},{"selector":"#agree","value":true}],"submit":true}' \
  $API/tabs/t_m4q7abk3v5x2/form
```

```json
{
  "submitted": true,
  "url": "https://example.com/thanks",
  "title": "Thank you"
}
```

`fields` holds 1 to 100 entries. Each has an element (named as under [Elements](#elements)) and a `value`:

- For a text field, a `textarea` or an editable element the value is a text. It replaces what is in the field. It is typed as described under [Typing](#typing), so a line break in a field with one line gets 400 `bad_request`.
- For a check box or a radio button the value is `true` or `false`. A radio button can't be turned off. Send `true` for another one of its group.
- For a `select` the value is the value or the label of an option. In one that takes several choices only this option stays chosen.
- File inputs, buttons, dates, times, colours and sliders can't be filled in this way and get 400 `bad_request`.

Before the first key the engine checks that

- every field is there, can be filled in, is enabled and is not read only
- every value fits its field: a number for a `number` input, an option that is there and enabled for a `select`
- the button in `submit` is there and is in the form with the fields

If one of these is wrong, nothing is typed. A field that is hidden or covered can still fail later, when the fields before it are filled in. If a field is only enabled or gets its options after another one is filled in, use two calls or a list of actions.

`submit` says what happens at the end:

- `false` is the default. The form is filled in and not sent.
- `true` presses the button that Enter would press, which is the first submit button of the form. If the form has none or it can't be seen, the engine presses Enter in the last of `fields` that has one line of text.
- An element, for example `{"selector": "#save"}`, presses that button.

If `submit` is not `false`, all fields and the button must be in the same form. Otherwise the call gets 400 `bad_request` and nothing is typed or sent. For fields that are in no form or a button outside of the form, use actions.

`timeoutMs` works as it does for actions. The answer can also have `arriving`, `dialogs`, `downloads` and `openedTabs`, as described under [Results](#results). If a field fails, `error.index` has its position in `fields`, starting with 0. The fields before it are filled in and stay so. `error.happened` has the dialogs, the downloads and the opened tabs of the whole call up to the error, in the form described under [Results](#results).

`differs` lists the positions of each `input` and `textarea` that does not hold what was typed, as described under [Typing](#typing). It is only there when there is one. In that case the engine does not press the button and `submitted` is `false`. Read the content, then correct the fields or send the form with an action.

`differsInEditors` lists the [editable elements](#editable-elements) that do not hold what was typed, for example `[{ "index": 1, "differs": "spacing" }]`. `index` is the position in `fields` and `differs` is one of the two words described under [Typing](#typing). It is only there when there is one. The form is sent all the same.

`submitted` is `true` when the submit event of the form reached the page. The page can still refuse the form after that or send the data in its own way. The site can refuse what it gets. Read the page to find out. It is `false` when

- `submit` was `false` or an `input` or a `textarea` differs
- the browser did not send the form, because a field is missing or not valid
- the page cancelled the click on the button
- the button runs a script that sends no form. The script may have sent data.

If a script sends a form while the fields are filled in and the user allows that, `submitted` is `true` as well. In a profile that does not ask, the engine watches only while it presses the button, so such a form does not count.

## Forms that are sent

What a form sends to a site often can't be taken back. That is why the engine asks the user before it lets a form go out. This is a setting of the profile. It is on in a new profile and `askBeforeSubmit` in the profile shows it. Only the user can change it, at the [prompt of the terminal](development.md#run-the-engine-in-a-terminal-with-a-prompt). There is no call for it in this API. A change counts from the next call on.

In the pages of a profile that asks, the engine keeps one listener that does nothing between calls. It hears when the browser reads a form to send it. In a tab that an agent opened it comes before the scripts of the page. A script can then not keep that moment from the engine or set old values back for it. For a tab that was open when the setting was turned on this begins with the next page that the tab starts to load after the change was answered. A page that the tab was loading at that moment does not have it. When the open page does not answer for 2 seconds, the command is answered then and the next page of that tab can be without it too. The log of the engine says so. The next page of a tab that a page opens while the command waits can be without it as well. Another command for the same profile that comes while this one waits, a new name for example, is answered at once and already shows the setting as turned on. The listeners are there when the command that turned it on is answered. A script can still do both in these places:

- a page that was written anew, for example with `document.open()`
- a page from before the setting was turned on that the browser kept and shows again when the tab goes back or forward
- a frame of another site
- the frame of a [check of a service](#check-boxes-and-picture-tasks-in-a-page)
- a frame with the `sandbox` attribute and without `allow-same-origin`
- a tab that a page opened, until that tab loads its next page. When the first page of such a tab is busy for long, the next one can be without the listener too
- a form inside a shadow root
- a form that a script moves into another tab or another window while it is sent
- a form that a script moves into another frame or page of the tab while it is sent, when the two differ in scheme, host or port, or when a page that differs from them in one of these lies between them. Two frames with nothing but their common page around them have that page between them

The user is asked before:

- a click on a button that sends a form, or on a label of one
- Enter in a text field, a `select`, a `textarea` or an editable element, also when there is no form, because many pages send a search or a message that way
- Enter or Space on a button that sends a form
- `POST /tabs/{id}/form` with `submit`
- a click, Enter or Space on something else while a text is on the page that a script could send, see [A press that sends no form](#a-press-that-sends-no-form)
- other submits that a script of the page starts while a call runs or in the half second after its last input, for example when a `select` changes. The engine stops the form and asks. If the user allows it, the form goes out. This also covers tabs that the call has opened. The question comes when the action is over. The action [`wait`](#waiting) asks while it runs. [What is not caught](#what-is-not-caught) has the exceptions.

A form that only closes a dialog of the page sends nothing. It needs no answer as long as no text that counts is on the page, see [A press that sends no form](#a-press-that-sends-no-form). With the setting off, forms are sent without a question. Uploads always ask.

The question shows the address of the page, the address the form goes to, the method, the button and every field with its label and its value, also hidden fields and boxes that are not checked. A disabled button is not in the question, because the browser does not send it. Of a password and the other [secret fields](#values-that-are-left-out) it shows only that they are there and how long they are. Here a hidden field with such a name counts as well. So does a field that holds the same value as a secret one. The value of a secret field is taken out of all other texts of the question. In the address the form goes to, the host stays.

Of a file it shows the name and the size. It shows up to 500 fields and says how many more there are. For a `select` with several choices, `value` has them as one text and `values` has them one by one. All texts have a limit:

- A value is cut after 10,000 characters and its real length is shown. The value of the button and the address the form goes to have the same limit.
- A name, a label, a type, a role or the text near a pressed element is cut after 200 characters.
- The question has `cutTexts` when one of these texts was cut that is not the value of a field. The user is told that its end is missing. In the same way `cut` says that values were cut earlier because the form is very large. `moreFields` is the number of fields that are not in the list.
- The origin of an address (scheme, host and port) is never cut, also not in a very large form. If an address is too long and its host has more characters than a real one can have, only the scheme is shown.
- If the secret fields of the form have more than 500 different values, all fields are shown as masked and the names and labels are left out. Of the address the form goes to only the start up to the host stays.
- The address of the page or of a frame is cut after 2,000 characters. If it is not a web address, only its scheme is shown. The value of a secret field is taken out of every address.

If other fields of the page hold a [text that counts](#a-press-that-sends-no-form), such as an editor beside the form, they are in the question too. This also goes for a form that a script sends.

In a very large form values are cut earlier, so that a question never has more than 1 MB.

The call waits for the answer. That time does not count towards `timeoutMs`. Without `approvalTimeoutMs` each question waits 120 seconds, or less in a wait, see [Waiting](#waiting).

`approvalTimeoutMs` is a whole number from 1000 to 1500000. It is the time in milliseconds for all questions of the call together, about forms, presses and uploads. Each question gets what is left of it. When nothing is left, the next question is not asked and the call gets 408 `approval_timeout`. A question still ends when the client disconnects. Give your HTTP client a time limit that is longer than `timeoutMs`, `challengeTimeoutMs` and `approvalTimeoutMs` together.

- If the user says no, the call gets 403 `approval_denied`.
- If there is no answer in 120 seconds (or less in a wait, see [Waiting](#waiting)) or in the time that `approvalTimeoutMs` leaves, the call gets 408 `approval_timeout`.
- If the page, the form, the button or a field changed in the meantime, the call gets 409 `approval_stale`. It gets the same answer when the form or the page went away and when a frame did not answer in time. The way the form is sent counts too: its encoding (`enctype`) and the window it goes to (`target` or, for a form without one, the default target in the `base` of the page), although the question does not show them. For a target with a line break or a tab and `<` in it the browser opens a new tab, also when a frame has that name. The engine counts it as a new tab. Read the content again before you repeat it. This is also the answer when the page disables the button of a form that is waiting for the user, or when its submit handler changes what the form sends. That holds also when the handler keeps the event from all other listeners or writes the page anew. The engine then ends the way to the next page with the browser's own stop. The page stays, but pictures, scripts, frames and requests that were still loading in that window end too. A request that a script had already sent can have reached the site although the script gets an error. The stop does not reach a new tab, another tab or a window of another site. So when a handler has kept the event from the engine, the engine looks at the form again while the browser reads it. If it is another one then, the engine takes it out of the page for that moment and puts it back, wherever the form goes. The browser does not send a form that is not in the page. A form whose handler lets the event go on is stopped without being moved. When the form is moved, it and what is typed in it stay, but a frame inside of the form loads again, the focus is gone and a scrolled part can be back at its start. A dialog inside of the form can lose its place in front of the page and a popover inside of it closes. A script that watches the page sees the form go and come back. A custom element inside of the form is connected a second time. A script that looks for the form in the page at that moment does not find it. A form in a table whose fields the parser put outside of it gets an `id` when it has none and those fields get a `form` attribute with that id. Both stay. When an element before such a form has the same id, the engine leaves the form in the page and the call says that the form can have been sent. A radio button outside of every form can lose its choice when a button of the same name belongs to such a form. One change is allowed: a field of the form may take the text of another field that the question showed. Many editors work like that. The text of a secret field is not allowed there. Only letters and digits are compared then, with their accents and vowel signs. A text without any, such as an emoji, has to be the same except for its spaces. Tags in `<>` or `[]` are left out first. An HTML entity with a number and those of `&`, `<`, `>` and quotes count as their character. Others are left out.
- If a script tried to send a form and the page removed that form, made it anew or moved it to another document before the user could be asked, the call gets 409 `approval_stale` too. Nobody is asked. During a [`wait`](#waiting) that still runs it is no error and the wait goes on. When the wait is over at that moment, the call gets the 409. It also gets the 409, during a wait too, when a frame did not say in time what it wanted to send.
- If a submit handler moves the form out of its frame and removes the frame, the form is not sent, also when nothing in it changed. The call ends well and its result has no `submitted`. There is one exception: when the handler moves the form into a frame beside its own and the form goes to a new tab, the form can be sent and the call does not say so.
- If a script of the page had sent the form and a frame does not answer in time after the engine let the allowed form go, the call can get 409 `approval_stale` with `"submitted": true`. The form can be on its way then.
- If another call takes a tab that the first call has opened, after the user said yes to the question about its page, the first call gets 409 `approval_stale` and sends nothing. The answer of the first call says whether that happened. When another call can do that is said under [What the user must allow](#what-the-user-must-allow).

A script of the page can send the form with `form.submit()` in every case of this list, which the browser does not announce, see [What is not caught](#what-is-not-caught). Apart from that, and apart from the case with `"submitted": true`, the engine did not send that form in the cases of this list, with two exceptions. The first: when a [challenge](#challenges) that takes the whole page comes after the user allowed the form, the engine stops no forms until it is over or until a tab of the call gets a new page, see [challenges](#challenges). If it does not pass by itself, the user gets the page and can send the form by hand. The engine does not see that. The call gets 409 `approval_stale` with a message that says that the engine does not know whether the form was sent, if the page or the form is another one after the challenge or if a script had sent the form and the user got the page. Read the content first.

The second: a changed form can still be sent when a script of the page puts it back into the page at that moment, whatever window it goes to. The engine can't tell whether the browser sent it then. A changed form can also be sent when the engine did not see that the browser read it, because the submit handler wrote the page anew or because a script kept that from the engine. A script can do that only in the [places where it can come before the listener of the engine](#forms-that-are-sent). This goes for every window, because a script can name another one only while the browser reads the form. For a changed form that goes to a new tab, to another tab or to a window of another site the engine also can't rule it out when a script has asked for the data of a form after the user said yes, for example with `form.submit()` in a click handler. The engine notices such a script in the window of the form and in every frame or page that it can follow a moved form into, see the [places](#forms-that-are-sent). It does not notice a script that sends a form inside a shadow root of another window, or in a frame that a script has written anew a moment before. The call gets 409 `approval_stale` then with a message that says that the changed form can have been sent and `error.submitted` is `true`. The call also says so when the page has the form out of its document while the browser reads it or when the page moves the form at the moment the engine takes it out. The call says so too when a submit handler keeps the event from the engine, changes the form and takes it out of the page or turns it into a form that closes a dialog. The browser never reads such a form and nothing is sent. The same answer comes when the page puts the old place of the form into the form while the engine has the form out. The form is then gone from the page. In all of these cases the message can also come when nothing was sent. Read the content before you do anything else.

Another form of the same call can have been sent before an error. Then the error has `"submitted": true` beside its message. This goes for every error of a call after such a form, also for 504 `timeout` when the site takes long to answer. It also goes for 503 `shutting_down` when the engine stops and for 401 `unauthorized` when the token changes during the call. If a call ends while the page can't say whether it got the form that the user allowed, `submitted` is `true` too, because the form can be on its way. In a profile that does not ask, the engine knows this only of the button that `POST /tabs/{id}/form` presses. Read the page before you do anything else, because the same actions could send the form twice. If the tab was closed, open the page again and look there.

A page can also send data without a form that the engine knows of. When that may have happened in a call that fails, the error has `"mayHaveSent": true` and its message says so at the end. An error whose own message already says that the page may have sent the text has the detail without the added sentences. Read the page before you repeat anything. This goes for every error of `POST /tabs/{id}/actions` and `POST /tabs/{id}/form` after one of these two things:

- The call pressed what counts as sending: the button of a form, or what the user is asked about in [a press that sends no form](#a-press-that-sends-no-form). In a profile that does not ask, the same presses count and nobody is asked. A file counts like such a press from the moment the engine gives it to the page, also when the page then takes its input away. When the page does not say in time what a press would send, the press counts.
- The page made a request that can carry a post after the first input of the call. An input is a move of the mouse, a key, a press of the mouse button, a turn of the wheel, a chosen option or a file. The request has another method than `GET`, `HEAD` or `OPTIONS`. It goes to the site of the page or of a frame that the call worked in, or it takes the tab to its next page, or its method is `PUT`, `PATCH` or `DELETE`. A frame counts as one that the call worked in after a click, a key, a choice or a file in it. A window without a web address of its own, such as one that a script wrote, has no site. There every such request counts. `www.example.com` and `api.example.com` are one site here. Beacons and the reports that a browser sends by itself do not count. A tab that the call opened counts like the page.

If the last input is less than half a second old and none of this has happened, the error waits until the half second is over. Many pages fetch a token first and send the data after that. The error does not wait past the time limit of the call. The next call on the same tab waits until it has answered. A call that works does not wait and says nothing of this.

The detail can be a false alarm. A site that counts clicks, reads its data with `POST`, saves a draft or asks for search hints with `POST` gives it after any input, and so does a page that posts to its own site by itself all the time. When the error has no `tabId`, the tab was closed, unless the error is 401 `unauthorized`. Open the page again and read it before you repeat anything.

An error without `mayHaveSent` does not prove that nothing was sent. It does not tell of

- data in the address of a `GET` request and data in a beacon
- a typed text, a chosen option or a click without a typed text whose script posts to another site with `POST`
- a typed text, a chosen option or a click without a typed text whose data goes out over a WebSocket
- a click on a control that never counts as sending, such as one that opens a menu, whose script sends a typed text to another site or over a WebSocket
- what a page sends at the moment it is left, from `pagehide` or `visibilitychange`. The browser does not tell of it.
- a request of a service worker or a shared worker. The same goes for a request of a web worker or of a frame of another site when the window closes at once.
- a form that a script sends into a new tab (`target="_blank"`) after a click without a typed text
- what another tab or the opener of the window sends after the page told it to
- what goes out more than half a second after the last input of a call that fails at once, what goes out after the time limit of a call and what goes out after the end of any call
- what a new tab sends in its very first moment, before the engine knows the tab
- a request after a click without a typed text while the page hangs. The browser tells of the request only when the page goes on.

A page can send the form by itself after the user has allowed it, for example when the mouse comes over the button. Then the engine does not press the button and `submitted` is `true`.

The engine looks at the page once more right before the button or the key goes down, after the mouse has arrived. If anything that the question showed is another one by then, for example because the page reacts to the mouse, the call gets `approval_stale` too.

An answer is good for one submit. If the page changes a value while the button is pressed or sends the form again, the user is asked again.

If a call ends with an error or its client disconnects, the engine still stops the forms that the page sends in the next half second after the last input. When a page is on its way or still loads, it takes longer, see the paragraph under [Results](#results). They are dropped and nobody is asked. The next call on the tab waits until that time is over.

A form that is held when a call ends is not sent by the engine. A script of the page can still send it, see [What is not caught](#what-is-not-caught). After a call that failed this also holds for a form that a page sends by itself in the half second after the last click or key. The tab then stays on that page. Load the page again or do the step again.

After a form that the user allowed, Back in the window can send the form of the page before once more. There is no question then, because no call runs.

### A press that sends no form

Many sites send a post, a comment or a message with a script and without a form. The engine can't see what a button does. So it asks before a press while a text is on the page that the press could send. No word on a button plays a part, only how the page is built.

These fields count, in all frames of the tab and in open shadow roots:

- a `textarea` or an editable element that can be seen and is not empty, whoever wrote the text. An editable element with only a picture in it is not empty.
- a field that the engine typed into, also an `input` with one line. It also counts when it is empty, unless the engine emptied it itself. If the page takes the field away, it still counts with the text that it held. If the page removes the frame that the field is in, it counts without its text.
- a `textarea` or an editable element whose text the page took at a key that `press` sent, whoever wrote the text. If the page removed the field at that key, it counts with the text that it held. This goes for a text that the engine did not write only as long as the frame of the field stays.
- a search field counts only for Enter in it and for the buttons in the same form or in the same part with the role `search`.

The engine empties a field with `Backspace` or `Delete`, with a key over a selected text or with a `type` whose text is empty. `Backspace` and `Delete` remove the selected text or one character. If more than that is missing after the key, the page took it. A number or a date that is not complete has an empty value and still counts. What a key does is judged on the field that had the focus before the key, also when the page moves the focus at that key.

A field whose text the page took, or a part of it, keeps the mark `taken` until the user allows a press. It keeps the mark also when it holds a text again. The engine sees that a part is missing at the end of a `type`, when a `type` selects the old text to replace it and at each key that `press` sends. `ArrowUp` and `ArrowDown` often put a suggestion or another number into a field, so after them only a field that is empty gets the mark. If a `type` does not come to its end, for example because the client disconnects, its field has the mark too. A field with a `maxlength` that holds exactly the first characters of the text does not get it.

A field counts until the user has allowed a press whose question listed it and one of these is true after that press:

- The field is empty, also when the page removed it after that.
- The field is gone and the question already showed it as `gone`. If the question showed the field while it was on the page, the next question shows it as `gone`. After that one is allowed too, the field does not count any more.
- The path or the query of the address changed.
- The page removed the field and made a request that counts as sent.

So a field that stays on the page with its text goes on counting. If the page puts a removed field back, it counts again. A field also stops counting when its page is gone. A request that counts as sent is not GET, is no beacon (`navigator.sendBeacon` or the `ping` attribute of a link) and goes to the host of the page or to a host below it. A `www.` at the start of the page's host plays no part.

While a field counts, the user is asked before every click and before Enter or Space on something that is not a field. These never ask:

- a field, a check box, a radio button, a `select` and a label of a check box, a radio button or a `select`. A label of a text field asks.
- an element with one of the roles `option`, `menuitemcheckbox`, `menuitemradio`, `checkbox`, `radio`, `switch`, `gridcell`, `treeitem`, `tab`, `combobox`, `listbox`, `textbox`, `searchbox`, `slider` and `spinbutton`
- a `summary`
- everything in a `toolbar`, a `menubar` or a `tablist` that comes before all fields that count. In one that has such a field before it or in it only a control with `aria-pressed`, `aria-haspopup` or `aria-expanded` does not ask. A field that is gone and one on the page around the frame of the bar are treated as a field before it.
- a control with `aria-haspopup`, `aria-expanded` or `popovertarget`
- a link to another path or query on the web, unless it has the role `button`

A part of such an element that is no control itself, for example a plain text in a `treeitem`, does not ask either. The same goes for a plain element in the label of a check box, a radio button or a `select`. It asks when a field that counts is in the same element or label. It also asks when the engine does not know where a field that counts was, because the field is gone or went away with its frame. For an element in a frame a field on the page around the frame is treated in the same way.

So a button such as "Cancel", "Close" or "Bold" asks as well when the page does not say what it is.

The question has the kind `submit` and `post` is `true` in its summary. Besides the fields it shows

- `pressed`: the role and the name of what is pressed. Without a name it is a hint such as a test id. The role is empty when the element has none.
- `near`: the name of the dialog around it, else the nearest heading before the first field that counts
- `target`: the address of the page. For a press in a frame it is the address of that frame. If the pressed control or a field that counts belongs to a form, it is the address of the form. The question then also has the `method` and the hidden fields of the form. When a script then sends that form with the same data, there is no second question. If the script sends it with a button that has a name and is not the pressed one, the engine holds the form and asks again with that button.

The fields are those that count and all others that are not empty in the same dialog, form or nearest part of the page. A field has `byAgent` when the engine wrote into it, `gone` when it is not on the page any more, `taken` when the page took its text or a part of it and `frame` when it is in another frame. A field with `taken` and a `value` still holds that value and the page took other text out of it. A field that a script of the page keeps short can have `taken` as well. So can an editor in which one `Backspace` removes a whole mention. A field that went away with its frame has no `value`. The values of the secret fields of all frames are taken out of every question, as long as those fields hold them. [What is not caught](#what-is-not-caught) has the exceptions.

When the page sends a text without a form, the result of the press has no `submitted`. If the call fails at a later action, the error has `mayHaveSent` and the text can be out already, so read the page before you repeat the call.

After the user says no, the same press with the same fields in that tab gets 403 `approval_denied` for 60 seconds without a new question. The message says so.

### What is not caught

Some ways to send data can't be told from other things a page does all the time. Others are over before the engine can act. The user is not asked when

- a script of the page sends data without a form and the press is not one that asks. A click on a button of a page without a text is an example.
- a script sends a text when its field loses the focus or at a click into another field
- a page saves a draft by itself while the engine types
- a page publishes in two steps, removes the field after the first one and already sends a request to its own site there, for example to save a draft. The text counts as sent then and the second step is not asked about.
- a page publishes in three steps and removes the field after the first one. The question about the second step shows the text as `gone`. After the user has allowed it, the third step is not asked about.
- a page changes the path or the query of its address after a press that the user allowed. The count of the fields in that question ends then, also when nothing was sent. A second button on the next step of the same page is not asked about.
- a text is in an `input` with one line and the engine did not type it, for example because the page filled the field itself
- a text is in a frame that does not answer at the moment of the press
- a frame with a text that the engine typed goes to another page before the press
- an element with the role `textbox` that is no field takes the keys with a script of its own
- a page takes a single key as a shortcut that sends
- a key is pressed while no field has the focus and the page reads the key itself. The same goes for a page that moves the focus into a field at that key and takes the character out of it at once.
- a page takes a selected text at the very key that removes it. This can't be told from a deletion. So after a `type` with an empty text an editor that keeps the text itself can still have it.
- a page removes a frame at a key that is no character, such as Tab, and the frame has a draft that the engine did not write
- a text is written in one tab and sent from another
- a control sends although the page marks it as one that opens something
- a script takes over a link to another path or query and sends
- a script changes the text between the press and its own handler
- the text is in a closed shadow root
- the button that sends is in a `toolbar`, a `menubar` or a `tablist` that comes before all texts that count
- an editable element sends at every Enter, also with Shift. One line of a text with line breaks can go out before the engine notices that the field lost its text. The engine then stops typing, see [Typing](#typing). If the page empties the field only after the next line break, more than one line can go out. Lines with the same letters make no difference.
- an editor takes each key out of its field, or a page changes what is typed, and it sends at every Enter, also with Shift. The engine does not notice it at the line break and types on, so each line can go out by itself.
- a script of the page calls `form.submit()`, which the browser does not announce. When a script does that at the moment at which the engine stops a changed form, the form of the script can go out, before or after the answer of the call. That can be the changed form itself. The call says that it sent nothing after the change and that a script of the page can have sent the data or can still send it. It can't say whether a script did.
- a submit handler changes the form and keeps the event from the engine, then a script sets the old values back while the browser reads the form. The same goes for a script that hides the reading from the engine and sets the old values back right after it. Both work only in the places that the list under [Forms that are sent](#forms-that-are-sent) names. The call can end well then although the changed form went out.
- a submit handler removes the frame of its form and a script of the page around it puts the form back while the browser reads it. The form can go to a new tab then and the call is not told.
- the page handles the form in a listener of its own that comes before the one of the engine
- the first script of a frame with a `javascript:` address sends a form at once. A form that follows a moment later can go out too. The same can happen in a frame whose window or document the page reads before the page in it has arrived.
- a tab that the page has just opened sends its own form while it loads or right after that. The form can go out before the engine has reached the tab. When the call ends while the first page of such a tab still loads, a form of that page goes out too. The same goes for the first page of another site in a frame.
- a call begins while the tab is on its way to another page and that page sends its form while it loads
- a page that arrives more than 5 seconds after the call has ended sends its own form, or one that arrives earlier sends it more than half a second after its content is there or more than 5.5 seconds after the call has ended. A form that waits for the pictures or the frames of the page, or for a script that the page does not wait for, goes out this way.
- the tab leaves for another page only after the call has ended and that page sends its own form. The browser does this by itself too: about a second after the connection to a page broke, it loads the page again.
- a script makes a form in a new shadow root or writes the page anew and sends the form at once
- a script sends a form more than half a second after the last input of the call
- a script sends a form in a tab that the call did not open
- a page that waits for its next page sends a form very late. The engine can't reach such a page. It holds forms there for the time that the call had left when the page was last reached, plus 120 seconds or what was left of `approvalTimeoutMs` for an answer of the user, plus 8 seconds and what was left of `challengeTimeoutMs` for a challenge, plus half a second. Without `approvalTimeoutMs` a call can last longer than that when the user answers several questions about its other tabs one after another.
- the page shows a [challenge](#challenges) that takes the whole page. The user has the page then, so the engine holds no form in any tab of the call until the challenge is gone or one of the tabs gets a new page, see [challenges](#challenges).
- a challenge that takes the whole page sends its own form. The page has to be one that came after the last click or key.
- a form is in a frame of Cloudflare, reCAPTCHA, hCaptcha or DataDome or in a frame that the service has put into its own and a script sends it. The engine can hold such a form for a moment before it lets it go. The form then goes out with what is in it at that moment, also when the service has changed it since it sent the form. The data of a button that is disabled by then is missing and a changed target counts. The browser checks the form again at that moment, unless the form or its button says that it is not to be checked (`novalidate` or `formnovalidate`). A form that the browser finds not valid then does not go out, for example when the service has emptied a required field. A script of the service that listens for the sending of the form runs at that moment and can stop it. When the button is no longer in the form, the form goes out without it and to the address of the form, also when the button named another one. A form that the service has taken out of its page by then does not go out.

The question can also show less or more than it should:

- A page can take a part of a text out of its field after the typing. The question then shows what is left without `taken`.
- The value of a secret field is taken out of a question only while that field holds it. If the page moves a secret into another field and out of its own, the question shows it there. The same goes for a secret of a frame that the page removed.

A page can also change what is sent after the user allowed it. The engine checks the form again when the submit handlers of the page have run. It does not see

- data that the page adds or changes in a `formdata` listener, while the browser puts the data together. A default target (`base`) that such a listener sets after the engine has looked at the form is not seen either. If the form was already another one at that look, the engine takes it out of the page whatever target the listener sets.
- a new value of an element that the page defines itself (a custom element that takes part in the form)
- a change by a listener of the page on `window` that was added for the capture phase before the engine came to the page
- a form that closes a dialog and that a submit listener turns into one that sends, when the listener then hides the event from all other listeners
- a change of the character set (`accept-charset`) or of the text direction (`dirname`)

When a frame does not answer at the end of a call, the engine can't take its guard out at once. It does so when the frame answers again. Until then the frame can hold a form that the user sends by hand. That ends by itself after the time that the call had left when the frame was last reached, plus 120 seconds or what was left of `approvalTimeoutMs`, plus 8 seconds and what was left of `challengeTimeoutMs`, plus half a second. With the default values this is about 5 minutes at most. With the largest values it is about 40 minutes. The tab stays open.

A page that the browser kept for the way back and that was left during a call still has the guard when it is shown again after that call. The engine takes it out a moment later, after about 50 ms. A form that is sent in that moment is not sent.

A yes also ends when the page goes away before the form is sent, even if the page comes back.

A form that a page sends while it is being left is not sent when the browser keeps that page. If the page comes back in the same call, the user is asked about the form then. In a later call nobody is asked about it.

The mouse does not wait for a frame of another site that hangs. A turn of the wheel over such a frame does, so the action `scroll` can run out of time there.

A form with a field that has the name of a built-in function, such as `getAttribute` or `parentNode`, can make actions and the content fail. Nothing is sent then without a question and no secret is shown.

So the question protects against an agent that sends a form by mistake. It does not protect against a page that wants to send something. An agent should still ask its user before it presses a button such as "Buy" or "Post".

## Captures

Capture a page as a PNG in one call. It opens a tab, loads the page, takes the capture and closes the tab:

```sh
curl -f -o page.png -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/","profile":"work","format":"png"}' $API/capture
```

Capture a tab that is open, here as a PDF:

```sh
curl -f -o page.pdf -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"format":"pdf","paper":"letter"}' $API/tabs/t_m4q7abk3v5x2/capture
```

The body of the answer is the file. Its `Content-Type` is `image/png` or `application/pdf`. An error is JSON as always. With `-f` curl does not write it into the file. Leave `-f` out to see the message.

The fields of both calls:

- `format` is `png` or `pdf`. It has no default.
- `fullPage` is only for PNG. The default is `true`, which captures the whole page. With `false` you get the part that the window shows.
- `paper` is only for PDF. It is `a4` or `letter`. The default is `a4`.
- `media` is only for PDF. The default is `screen`, so the PDF has the colours and the layout of the page on the screen. With `print` the page uses its print styles, if it has any.
- `save` also writes the file into the capture folder when it is `true`. The default is `false`.
- `timeoutMs` is a whole number from 1 to 300000. The default is 60000. It covers the whole call: the wait for other calls on the tab, the load of the page, the wait for other captures and the capture. Only the copy for `save` is not in it.
- `challengeTimeoutMs` is described under [Challenges](#challenges).

A field that does not fit the format gets 400 `bad_request`.

`POST /capture` also takes `url` and `allowLogin` as described under [Tabs](#tabs). `profile` is the id or the name of a profile. Without it the call uses the default profile. If none is set, it gets 400 `bad_request`. The user sets it with `default <name>` at the [prompt of the terminal](development.md#run-the-engine-in-a-terminal-with-a-prompt) or with `--default-profile` at its start. The engine started alone gets one with a `settings.update` line on stdin.

If the site asks for a login, `POST /capture` gets 409 `login_required` and keeps its tab. Ask the user to sign in there, then call `POST /tabs/{tabId}/capture`. After 409 `challenge_required` and `page_changed` the tab stays open too. After any other error it is closed.

### Pages that change

If the tab goes to another page during a capture, the call ends at once with 409 `page_changed`, because the file would show parts of two pages. This also happens when the page loads itself again or gives itself a new document with a `javascript:` address. The tab stays open and the error has its `tabId`. Read its address in the list of tabs and capture it again if it is the page you want. A change of the address without a new page, such as another fragment, does not end a capture.

### Content that loads late

Before every capture the engine scrolls from the top of the page to its end and waits up to 5 seconds there for images and the network. It scrolls 60 steps and 30 seconds at most. Then it goes back to the top, or with `"fullPage": false` to the place where the page was. It also goes back when the capture fails or the client disconnects.

The page is scrolled with the wheel of the mouse. The engine keeps the mouse away from a number, a date or a `select` that has the focus, so a capture does not change its value.

Only the page itself is scrolled. A box with its own scrollbar is not scrolled through, so content in it that loads late can be missing. If the scrolling moves such a box, the engine puts it back before the capture. The tab does not have to be the one in front.

### Elements that stay in place

Some pages keep an element in place while they scroll, such as a bar at the top or a dialog in a corner (`position: fixed`). The browser prints such an element on every page of a PDF. With `"media": "screen"` the engine gives these elements `position: absolute` for the time of the print and then puts them back, so each is printed once. A page can see that change and can undo it. The element is then printed on every page. With `"media": "print"` nothing is changed.

Where an element is printed follows from the layout of the page. Mostly that is where it stands when the page is at its top. An element inside a block that has a `position` of its own is printed in that block, which can be further down. If the block cuts off what is outside of it, the element can be missing. One that lies above the top of the page is not printed.

Two kinds of elements are left as they are:

- An element that would make the page more than 5 percent wider that way. That is one that reaches far past the side of the window to which the page can scroll, or a bar with a closed menu beside the window at that side. With an element that makes the page wider by less, such as a bar whose content sticks out by a few pixels, the whole PDF is printed smaller by as much.
- An element that lies completely beside the window at the left or the right, such as a closed menu.

What the window shows of such an element is printed on every page, as without the change.

The browser prints the whole PDF smaller when an element that was changed reaches past the right side of the paper. This still happens in two cases:

- The element lies in the window but reaches further right than the paper is wide.
- The page is written from right to left, and the element lies partly in the window and reaches past its right side. The same is true for a bar with a closed menu beside the window at the right.

With `"media": "print"` the engine does not change these elements, so they do not have this effect.

A `::before` or `::after` that stays in place is not reached. The same is true for an element in a closed shadow root or in a frame.

### Large pages

A PNG ends at 50,000 CSS pixels. A page that is wider than 16,384 CSS pixels is cut at its right side. In both cases the answer has the header `X-Tabganger-Truncated: true`. The height is measured once before the picture is taken. If the page grows after that, the new part is missing. If it gets shorter, so does the picture. A bar that is fixed to the window appears once, where it is when the page is at its top.

### Zoom

A PNG follows the zoom that the user has set for the site in the browser. At 125 % the page has the layout it has in the window and each CSS pixel is 1.25 times as large in the file. Nothing is cut because of the zoom. The limits above count CSS pixels, so the file can have more pixels than that.

### Colours

A PNG has the colours as the display shows them. They follow the colour profile of the display and can differ slightly from the CSS values of the page. A picture of a whole page is taken in parts. A part of it can have the exact colours that the page names where the rest has the colours of the display.

### Saved files

With `"save": true` the file is in the answer and in the capture folder. The folder is `~/Pictures/Tabganger`, the one from the start option `--capture-dir` or the one that the user set with `captures <folder>` at the [prompt of the terminal](development.md#run-the-engine-in-a-terminal-with-a-prompt). If it is missing, the engine creates it with access only for you. It must not be the data folder of the engine or a folder in it. A folder that can't be used gets 400 `bad_request` before the page is opened. The header `X-Tabganger-File` has the full path, percent-encoded.

A name is made of the time in UTC, the id of the profile and six random characters, for example `2026-12-24T09-30-00Z_p_k3v5x2m4q7ab_x7k2m4.png`. Nothing from the page or the call is in it. Only you can read the file. The engine never deletes saved files. While it writes one, the name starts with a dot and ends in `.part`. If the engine is killed at that moment, the `.part` file stays. A later save removes it once it is an hour old.

## Pages that need a login

If a site sends the tab to a page to sign in, the call gets 409 `login_required`. The tab stays open and the error has its `tabId`. Ask the user to sign in there, then repeat the call with `POST /tabs/{tabId}/navigate`. When the browser of the profile runs without a window, the user can't do that. The error then has `"headless": true` and another message, see [A profile without a window](#a-profile-without-a-window).

The check is a rule of thumb. It looks at the address after the redirects. A path segment such as `login`, `signin`, `sso` or `auth` counts. It does not count when the requested path had the same word at the same place, the host is still the same and the new path does not end in such a word. The same path under another host name of the same site is the page that was asked for, and so is a folder in place of its index file, such as `/docs/auth` after `/docs/auth/index.html`. Both hold only when the query has no new field. Fields can go, change their order or be written in another way. A host counts too when its name starts with `accounts.`, `login.`, `signin.`, `auth.` or `sso.`, such as `login.example.com`, `auth.lan` in a home network or a site that is itself named `login.com`. In front of the name of a site more counts: `idp.`, a number behind `login` or `auth`, and `www.` in front of each of these names. `login2.example.com` and `www.login.example.com` count. A site that is itself named `auth0.com` does not. The host does not count when the visit stays on its host, also behind `www.` or on another port, or when the requested host starts with one of the first five names. The same path on another host is not taken for the same page when the part in front of the name of that host starts with one of the names above, `idp.` and the numbers included, or with `id.`, `identity.` or `account.`. A host below the one that was reached is another host only when the name of the reached host starts with one of the first five names, also behind `www.`, and the name of the requested host does not: a visit to `app.login.example.com/inbox` that ends on `login.example.com/inbox` gets 409. `m.id.example.com/inbox` before `id.example.com/inbox` and `app.login2.example.com/inbox` before `login2.example.com/inbox` are the same page. A site that is itself named `login.gov` has nothing in front of its name, so `m.login.gov/a` before `login.gov/a` is the same page too. The same host on another port or behind `www.` is never another host. `id.` is also the address of a language version of a site, so a move to it gets 409 when its path has a sign-in word, with `"allowLogin": true` as the way out. The names `id.`, `identity.` and `account.` count only for the same path, so a visit from `/inbox` to `id.example.com/start` is not found. The engine knows the common endings of two parts, such as `co.uk`. For this check it also takes the two letters of a country behind `ac`, `co`, `com`, `edu`, `go`, `gob`, `gov`, `mil`, `ne`, `net`, `nom`, `or` or `org` for such an ending, as in `co.il`. That is a guess. A site that is itself named like such an ending and has hosts of its own is read as many sites, so a move between two of its hosts gets 409 when the path has a sign-in word, and a host such as `idp.` in front of its name is not found. The guess misses other endings. Under one of those a site that is itself named `auth0` or `idp` gets 409 when a visit reaches it from another site. A request for a path that ends in a sign-in word, such as `/login`, is a direct visit to a sign-in page and gets that page. It misses a site that shows its login form without a redirect. If it is wrong for a page, send `"allowLogin": true`.

A site can also ask for a user name and password in a dialog of the browser (HTTP Basic authentication). The API can't fill in that dialog, so the call gets 502 `navigation_failed` with a message that says so.

## Challenges

Some sites show a CAPTCHA or another check before they let a visitor in. The engine never solves such a challenge and never clicks, types or scrolls in a page where it has found one. It hands the page to the user.

The engine looks for a challenge

- about once a second while a page loads and once more when it has loaded
- before it reads or captures a page
- before each action, before each field of a form and before it sends the form
- after the user has allowed a form or an upload, before the click, the key or the upload goes on
- about once a second while it types a long text, turns the wheel or scrolls a page for a capture
- about once a second during the action `wait`
- before it asks the user about a form that a script tried to send, also in a tab that the page has opened

A challenge that appears between two looks can still get what the engine does until the next one. If the engine finds a challenge:

1. The engine waits up to 8 seconds for it to pass. Many checks pass without the user.
2. If the challenge is still there, the tab gets an entry in `attention`, the browser window comes to the front with this tab in it and the call stays open. The engine looks at the page every second.
3. When the user has solved it, the entry goes away and the call carries on. Its answer is the same as without a challenge. If the page is a new one after that, refs from before are gone. An action, a form or a capture that was under way then gets its usual error, such as 409 `page_changed`. If the user had allowed a form right before the challenge, that error can be [409 `approval_stale`](#forms-that-are-sent).
4. If the user does not solve it in the time of the call, the call gets 409 `challenge_required` with the `tabId`. The tab and its entry stay, also after `POST /capture`. If the challenge is in a tab that the page has opened, the message says so and `attention` has the id of that tab.

After a `challenge_required` ask the user to solve the challenge in the browser window. Then repeat the call on this tab. After `POST /capture` that is `POST /tabs/{tabId}/capture`. In a list of actions `error.index` names the action that did not run or was not finished because of the challenge. In a form it names the field. It is not there when the challenge came before the first field or after the last one.

The [question about forms](#forms-that-are-sent) depends on the kind. The picture tasks of reCAPTCHA and hCaptcha lie over an ordinary page. A form that this page sends is still stopped and the user is asked about it, also during the wait. If the user has just allowed a form that a script had sent, that form goes out after the task. If the page sends it by itself during the task, it counts as sent. The user is asked about the next one after that. All other kinds take the whole page. While such a challenge is there, the engine stops no forms in any tab of the call, because it would stop those that the user sends. Before that it asks about each form that it has already stopped. It does not ask about the form that the challenge sends by itself, which goes out. A form in a page in which the user was already asked about another one is not taken for that. A page that comes new in one of these tabs in that time has the guard from its first moment. With it the guard is back in every tab of the call until the next look at the tab with the challenge. That look comes about a second later, or a few seconds later when the new page is still loading. If the challenge is still there then, the engine asks about what was stopped meanwhile, except for the form that a challenge page sends by itself. After that the guard leaves again. While the guard is back, a form of a challenge page is asked about too when that page is older than the call or than the last thing that the engine did in it. A frame in such a new page gets the guard a moment after it begins. So does a page that comes back with the Back button. A tab that is opened in that time has no guard until the guard is back. A form that a page sends after the challenge has gone and before the next look, without going to a new page, can go out without a question. A form that a new page holds when the call ends with `challenge_required` is not sent. If the user had just allowed a form when such a challenge came, the user is asked about it again after the challenge. There is one exception: a form that a script had sent, when the challenge did not pass by itself and the user got the page. Then the call gets 409 `approval_stale`, because nobody knows what became of the form. If the page has sent that form before the user got the page, nobody is asked again, the engine does not press the button and `submitted` is `true`. This goes only for a form. The engine does not notice a text that the page sends without one during the challenge. The engine never presses the button a second time after a challenge without a new answer.

`challengeTimeoutMs` is a whole number from 0 to 600000. The default is 120000. With 0 the call does not wait for the user and answers after the 8 seconds. For `GET /tabs/{id}/content` it is a value in the query, as in `/content?challengeTimeoutMs=0`. For all other calls it is a field of the body. The time is for the whole call, also when a list of actions meets several challenges. The time between two looks and the time for an answer do not count towards `timeoutMs`. The looks themselves do, so a page that hangs ends the call with 504 `timeout`. Give your HTTP client a time limit that is longer than both together.

After such a call has ended, also because its client went away, the engine looks every 30 seconds for another 15 minutes and at each call on the tab that opens, reads, captures or changes a page. When the challenge is gone, so is the entry. When the 15 minutes are over, the engine removes the entry and closes the tab if `POST /capture` had opened it. The entry also goes away when the tab or its browser closes.

`GET /status` has the entries:

```json
{
  "attention": [
    {
      "kind": "challenge",
      "challenge": "cloudflare",
      "profileId": "p_k3v5x2m4q7ab",
      "tabId": "t_m4q7abk3v5x2",
      "url": "https://example.com/",
      "since": "2026-12-23T21:00:00.000Z"
    }
  ]
}
```

`url` is the address without its query. If the page changes while the entry is there, `url` and `challenge` follow at the next look. `since` stays. `challenge` is one of these:

| Kind | What the engine found |
|---|---|
| `cloudflare` | the waiting page of Cloudflare, or its check box on a page with little text and no fields as long as the box has no answer |
| `recaptcha` | the open picture task of reCAPTCHA |
| `hcaptcha` | the open task of hCaptcha |
| `datadome` | a check from DataDome |
| `perimeterx` | a check from PerimeterX |
| `google_sorry` | the page of Google about unusual traffic |
| `blocked` | a page with little text and no fields that says "blocked by network security" |
| `generic` | a page with little text and no fields that asks whether you are a human or a robot |

Little text means fewer than 600 characters that can be seen. A field is a text field, a check box, a list or another element for input that can be seen in the page itself. Fields in frames do not count, with one exception: the check box of Cloudflare is judged by the document that it is in. The waiting page of Cloudflare is known by its script. Its title and its elements count only on a page with little text and the elements only when they can be seen.

The list of signs is a rule of thumb. It can miss a challenge, for example one in another language, or take an ordinary page for one. Such a page stays closed to content, captures, forms and actions as long as it has the sign. The badge of reCAPTCHA and the check boxes of reCAPTCHA and hCaptcha do not count. The check box of Cloudflare does not count when the page or the frame that it is in has fields, such as a form to log in or to sign up. It also does not count once it is solved. The engine knows that by the field `cf-turnstile-response` in the same page or frame. If a page with little text and no fields has this box and gives that field another name, it stays closed also after the user has solved it. A page that does not answer within a second counts as one without a challenge, unless the engine has already seen one there.

### A profile without a window

When the browser of the profile runs without a window, the user can't see the page. The engine still waits up to 8 seconds for the challenge to pass. After that the call gets 409 `challenge_required` at once, whatever `challengeTimeoutMs` says. The tab stays open and gets no entry in `attention`. The error has the field `headless` with the value `true`. Its message names the way out:

```json
{
  "error": {
    "code": "challenge_required",
    "message": "The site shows a check that only a person can pass (such as a CAPTCHA) and this profile runs without a window. Ask the user to open the profile in a window, to pass the check on this site there and to close the profile again. Then open the page again. The tab is closed when the window opens.",
    "tabId": "t_m4q7abk3v5x2",
    "headless": true
  }
}
```

The tabs of the profile close when the user opens it, so open the page in a new tab after that. The same goes for a `challenge_required` about a tab that the page has opened. For a check in a [part of a page](#check-boxes-and-picture-tasks-in-a-page) the message asks the user to leave the window open while the agent works on that page, because such a check comes again with the page. A page to sign in gets 409 `login_required` with the same field and a message on the same pattern.

### Check boxes and picture tasks in a page

Many ordinary pages have the check box of reCAPTCHA, hCaptcha or Cloudflare or a frame of DataDome in them. Such a page can be used, but what is in the frame of the service is for the user alone. The engine sends no click and no key into it, whether an action names a ref, a selector or a point that the frame covers, or a key is pressed while the focus is in the frame. The same goes for a form and an upload. The call gets 409 `challenge_required` at once and does not wait. Its message names the service. The tab gets no entry in `attention`. Ask the user to do the check in the browser window, then read the content again.

The page can also have a frame with another page from the site of the service. If all of that frame is one editable element, the engine can type into it only while the browser window is in front. Otherwise the call gets 400 `bad_request` and nothing is typed. Ask the user to bring the window of the tab to the front, then repeat the call. A text field in such a frame takes the text also when the window is not in front.

`snapshot` has the line of the frame and nothing of what is in it. `elements` has nothing of it either.

## What the user must allow

Renaming a profile, deleting a profile and uploading a file always wait for the user. Sending a form does too, unless the user turned that off for the profile. The Mac app that asks has not been tried step by step yet, so the engine started alone has the option `--approve`:

- `ask` is the default. The engine writes a line of the type `approval.request` to stdout and waits for an answer on stdin.
- `allow` allows everything without a question.
- `deny` refuses everything without a question.

The answer to a question is one line with the `requestId` from the request:

```json
{"type":"approval.resolve","id":"1","requestId":"<requestId of the question>","allow":true}
```

For each profile one question to rename it and one to delete it can be open. For each tab one question about an upload, a form or a press can be open. A second call to rename or to delete the same profile gets 409 `approval_pending` while the first one waits. So does every call on a tab with an open question, except the one that closes it. This also covers a tab that a call has opened when the question is about its page. There a call that comes less than a quarter of a second before the answer is not turned away. It begins when the answer is there. A list of actions, a form call or a `navigate` to another page can then take the tab from the first call. Wait for the answer to the first one.

A question can be answered once. It ends without an answer after 120 seconds (or less in a wait, see [Waiting](#waiting)) or the time that [`approvalTimeoutMs`](#forms-that-are-sent) leaves, when the page goes on by itself or takes the form away during a wait, when the client disconnects, when the profile is renamed or deleted in the meantime, when the tab of the call closes, when the token changes and when the engine stops. An answer that comes after that has no effect.

## Limits

- When there are 100 profiles, `POST /profiles` gets 429 `too_many_profiles`. A `profiles.create` line on stdin still works.
- A profile holds 20 tabs opened through the API. One more gets 429 `too_many_tabs`. A tab opened by a page counts too. If it is one too many, it is closed. It is also closed if the engine has closed the tab that opened it by then, for example after a `DELETE`. A tab that is still being opened for a call that has ended counts until it is closed.
- A tab closes after 30 minutes without a call on it. Listing the tabs is not a call on them.
- Calls on one tab run one after another. The time in `timeoutMs` includes the wait for the calls before it and the start of the browser.
- At most 2 captures take their picture or print at the same time, in all profiles together. The others wait and the wait counts towards their `timeoutMs`.
- Reading a page has 60 seconds, without the wait for a [challenge](#challenges).
- When a call runs out of time, it gets 504 `timeout` and its tab is closed. If the call was still waiting for another one, the tab stays open and the error has its `tabId`. It also stays open when an action gave up by itself, as described under [Actions](#actions). When the page is busy at that moment, the answer can come some seconds after `timeoutMs` and the tab is closed when the page has not answered by then. The error says so.
- When the client disconnects, the page stops loading and a capture ends without a file. Actions stop where they are. What they have done stays. If the page does not stop soon, its tab is closed. A tab that the call was about to open is closed, unless the user has to solve a [challenge](#challenges) in it.
- Closing a tab does not wait for the calls on it. They get 404 `tab_not_found`. The same happens when the user closes the tab or the page crashes. When the browser of the profile ends while a call is open, because the user quits it, the system ends it or it fails, the call gets 502 `browser_ended`. When the user closes a tab, the calls on it get their answer about a second later, because the engine waits that long for the news that the whole browser ended. A call whose time ends within that second gets 404 `tab_not_found` as soon as its time is up. A browser that needs more than a second to end after it has closed its tabs gives those calls 404 `tab_not_found`. A later call on one of its tabs gets 404 `tab_not_found`. A call that the user had already answered with no keeps its 403 `approval_denied`, also when the tab closes or the browser ends right after.
- When the token changes, every call that is still open gets 401. When the engine stops, it gets 503 `shutting_down`. An error of actions or a form can take a second then, because the engine finds out first whether a form was sent.

## Errors

Every error has this shape:

```json
{ "error": { "code": "tab_not_found", "message": "This tab does not exist or was closed. Open a new tab." } }
```

`error.tabId` is there when the call left a tab open. The one exception is the 401 after the token was changed during a call. The tab stays open but the answer can come without a `tabId`. List the tabs with the new token to find it. `error.index` and `error.results` are there when an action failed, see [Results](#results). `error.happened` is there when the page showed a dialog, offered a download or opened a tab after the last action that finished or while a form was filled in, see [Results](#results). `error.index` is also there when a field failed, see [Forms](#forms). `error.submitted` is `true` when the call had sent a form before the error or can have sent one, see [Forms that are sent](#forms-that-are-sent). Otherwise it is not there. `error.mayHaveSent` is `true` when the call may have sent data in another way before the error, see the same section. When both would be true, only `error.submitted` is there. `error.headless` is `true` in a `login_required` or a `challenge_required` when the browser of the profile runs without a window, see [A profile without a window](#a-profile-without-a-window). Otherwise it is not there. Use the code in a program. The wording of a message can change.

| Status | Code | Meaning |
|---|---|---|
| 400 | `bad_request` | the path, the body or a field is not valid |
| 400 | `name_invalid` | the name is empty, too long or has characters that are not allowed |
| 401 | `unauthorized` | the token is missing, wrong or was changed during the call |
| 403 | `forbidden` | the request breaks one of the first three rules above |
| 403 | `approval_denied` | the user said no |
| 404 | `not_found` | there is no such call |
| 404 | `profile_not_found` | there is no such profile |
| 404 | `tab_not_found` | the tab does not exist or was closed |
| 404 | `element_not_found` | the page does not have the element of an action or a field |
| 408 | `approval_timeout` | the user did not answer in 120 seconds (or less in a wait, see [Waiting](#waiting)) or in the time that `approvalTimeoutMs` leaves |
| 409 | `name_taken` | another profile has this name |
| 409 | `login_required` | the site asks for a login, see above |
| 409 | `challenge_required` | the page shows a check that the user has to solve, see [Challenges](#challenges) |
| 409 | `approval_stale` | the profile, the file, the file input, the form or the page changed after the user was asked, a form was gone before that, a frame did not answer in time or another call took a tab that the call had opened |
| 409 | `approval_pending` | the user is already being asked about this profile, this tab or its page |
| 409 | `page_changed` | the tab went to another page during a capture or while text was typed. Also when the page took a text at a line break, see [Typing](#typing). Also when the page or a frame changed while an action or a form was under way |
| 409 | `frame_unreachable` | the engine can't reach a frame of the page any more, so it can't watch the forms in it and does nothing in the page. Load the page again with `navigate`. Also when the page itself or the frame of the press did not say before a press which texts it has. Nothing was pressed then. Read the content and try again. Another frame that does not answer does not stop a press |
| 413 | `too_large` | the body is larger than 1 MB or the headers are too large |
| 415 | `unsupported_media_type` | the body is not sent as `application/json` |
| 429 | `too_many_tabs` | the profile has 20 tabs open |
| 429 | `too_many_profiles` | there are 100 profiles |
| 500 | `internal` | something failed in the engine, its log has the details |
| 500 | `delete_incomplete` | the profile is gone but its folder could not be removed yet |
| 502 | `navigation_failed` | the page could not be loaded |
| 502 | `browser_launch_failed` | the browser of the profile did not start. The message says so when the computer has no screen for a window. For a profile in Google Chrome it also says when Chrome is not installed or does not answer |
| 502 | `browser_ended` | the browser of the profile ended while the call was open. Its tabs are gone. A new tab starts the browser again |
| 503 | `browser_missing` | the browser is not downloaded yet |
| 503 | `shutting_down` | the engine is stopping |
| 504 | `timeout` | the call ran out of time |

The message of `navigation_failed` has the name of the browser's error if there is one, for example `net::ERR_NAME_NOT_RESOLVED`. No message repeats a URL, a token or a value from the call.

## Log

The engine writes one line per call to stderr with the method, the pattern of the path, the status and the time in milliseconds. A call whose client went away has the status 499. URLs, titles, names, selectors, typed texts, the fields and buttons of forms, file paths, tokens and headers are not logged.

## Activity log

The file `activity.log` in the data folder says what was done in your profiles. Only you can read it. The engine writes one JSON object per line:

```json
{"time":"2026-12-23T22:10:04.120Z","profileId":"p_k3v5x2m4q7ab","profile":"work","action":"navigate","url":"https://example.com/search?q=…&page=…","tabId":"t_m4q7abk3v5x2","outcome":"ok"}
```

- `profile` is the name of the profile at that moment.
- `url` is the address of the page when the action ended. For a question it is the page that the user was asked about. It is there when there is a page. User name, password and fragment are left out. Each value in the query is replaced by `…` and its key stays. A part of the query without `=` is replaced as a whole. Of an address that is not on the web only the scheme is shown, such as `about:`. An address is cut after 2,000 characters.
- `outcome` is `ok` or the code of the [error](#errors). A call whose client went away has `client_gone`.

These are the actions:

| Action | When |
|---|---|
| `tab.open`, `navigate`, `content`, `capture`, `tab.close` | the calls on a tab. A `tab.close` that no call asked for has a `reason`, see below. |
| `action.click` and so on, one for each type | each action of a list, up to the one that failed |
| `form.fill`, `form.submit` | the fields were filled in, the form was sent |
| `approval.asked`, `approval.allowed`, `approval.denied` | a question to the user and the answer. `kind` is `submit`, `post`, `upload`, `profile.rename` or `profile.delete`. `post` is a [press that sends no form](#a-press-that-sends-no-form). |
| `challenge.seen`, `challenge.cleared` | the engine saw a challenge and saw it go. `challenge` has its kind. A challenge that is gone before the engine's first look at the page leaves no line. |
| `profile.create`, `profile.rename`, `profile.delete` | the calls for profiles. A profile that could not be created has no line, because it has no id. |
| `browser.open` | the user opened the browser of a profile |

These are the values of `reason`:

| Reason | Why the tab was closed |
|---|---|
| `idle` | no call used it for 30 minutes |
| `error` | a call failed or ran out of time, or the page crashed |
| `capture` | a `POST /capture` was done with it |
| `challenge` | nobody solved the challenge in a tab of `POST /capture` |
| `too_many_tabs` | a page opened it and the profile was full. The line has no `tabId`. |
| `opener_closed` | a page opened it while the engine closed the tab of that page. The line has no `tabId`. |
| `profile_closed` | the engine closed the browser of the profile, also because the profile is deleted or the engine stops |

A tab that the user closes has no line. Neither have the tabs of a browser that the user quits or that ends by itself.

A call for actions or a form that ends before its first action has one line with the code of the error. It names the first action of the list or `form.fill`. This happens when the call waits too long for another one, when its client goes away in that time or when the user is being asked about the tab. The line of a capture with `save` comes after the file is saved, so its `outcome` is the one of the whole call.

A call that names no known tab or profile and a call with a wrong body have no line.

The log never has typed texts, the values of forms, selectors, refs, pressed keys, the paths of files, cookies, the token, titles, the content of pages or the messages of errors. An upload of the log is refused like that of any other file in the data folder. The path and the keys of an address come from the site and stay as they are.

When the file is larger than 5 MB before a new line, it is renamed to `activity.log.1` and a new one starts. An older `activity.log.1` is deleted then. If the file can't be renamed, for example because a folder has the name `activity.log.1`, the engine says so once on stderr and goes on in the same file.

If the log can't be written, the engine says so once on stderr and goes on with its work. If a line was cut short, for example because the disk was full, the next one still begins on a line of its own. If something other than a file has the name `activity.log` when the engine starts, there is no activity log until the next start. When the disk is so slow that 10,000 lines wait for it, new lines are left out until it has caught up. When the engine stops, it waits 1.5 seconds at most for the last lines.
