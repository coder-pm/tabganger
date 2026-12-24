# API

The engine has an HTTP API on your own computer. A local agent uses it to open pages in the browser profiles you logged in to. This page describes the API as it is now, in the engine started from the source code.

These parts are not built yet: reading the content of a page, actions such as clicking and typing, filling in forms and the Mac app.

## Address and token

Start the engine alone as [Development](development.md) describes. The API is then at `http://127.0.0.1:7717/v1`. Another port can be set with `--port`. If another program uses the port, the engine runs on without the API and `state.api` on stdout has the error `port_in_use`.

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
| `POST /tabs/{id}/capture` | `format`, optional `fullPage`, `paper`, `media`, `save`, `timeoutMs` | 200 with the file |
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

`browser.status` is `missing`, `installing`, `ready` or `failed`. `progress` goes from 0 to 1 during the download of the browser. `tabs` counts the tabs that agents have open. `attention` is always empty for now.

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
      "createdAt": "2026-12-23T21:00:00.000Z",
      "status": "stopped"
    }
  ]
}
```

`status` is `stopped`, `starting`, `running` or `closing`. `askBeforeSubmit` can't be changed through the API.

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
- `challengeTimeoutMs` is a whole number from 0 to 600000. It has no effect yet.

In these tabs the engine answers dialogs by itself. `alert`, `confirm` and `prompt` are dismissed. The question whether to leave a page is answered with yes. Downloads are cancelled.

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

A field that does not fit the format gets 400 `bad_request`.

`POST /capture` also takes `url`, `allowLogin` and `challengeTimeoutMs` as described under [Tabs](#tabs). `profile` is the id or the name of a profile. Without it the call uses the default profile. If none is set, it gets 400 `bad_request`. The engine started alone has no default profile until it gets one with a `settings.update` line on stdin.

If the site asks for a login, `POST /capture` gets 409 `login_required` and keeps its tab. Ask the user to sign in there, then call `POST /tabs/{tabId}/capture`. After 409 `page_changed` the tab stays open too. After any other error it is closed.

### Pages that change

If the tab goes to another page during a capture, the call ends at once with 409 `page_changed`, because the file would show parts of two pages. This also happens when the page loads itself again. The tab stays open and the error has its `tabId`. Read its address in the list of tabs and capture it again if it is the page you want. A change of the address without a new page, such as another fragment, does not end a capture.

### Content that loads late

Before every capture the engine scrolls from the top of the page to its end and waits up to 5 seconds there for images and the network. It scrolls 60 steps and 30 seconds at most. Then it goes back to the top, or with `"fullPage": false` to the place where the page was. It also goes back when the capture fails or the client disconnects.

Only the page itself is scrolled. A box with its own scrollbar is not scrolled through, so content in it that loads late can be missing. If the scrolling moves such a box, the engine puts it back before the capture. The tab does not have to be the one in front.

### Large pages

A PNG ends at 50,000 CSS pixels. A page that is wider than 16,384 CSS pixels is cut at its right side. In both cases the answer has the header `X-Tabganger-Truncated: true`. The height is measured once before the picture is taken. If the page grows after that, the new part is missing. If it gets shorter, so does the picture. A bar that is fixed to the window appears once, where it is when the page is at its top.

### Zoom

A PNG follows the zoom that the user has set for the site in the browser. At 125 % the page has the layout it has in the window and each CSS pixel is 1.25 times as large in the file. Nothing is cut because of the zoom. The limits above count CSS pixels, so the file can have more pixels than that.

### Colours

A PNG has the colours as the display shows them. They follow the colour profile of the display and can differ slightly from the CSS values of the page.

### Saved files

With `"save": true` the file is in the answer and in the capture folder. The folder is `~/Pictures/Tabganger` or the one from `--capture-dir`. If it is missing, the engine creates it with access only for you. It must not be the data folder of the engine or a folder in it. A folder that can't be used gets 400 `bad_request` before the page is opened. The header `X-Tabganger-File` has the full path, percent-encoded.

A name is made of the time in UTC, the id of the profile and six random characters, for example `2026-12-24T09-30-00Z_p_k3v5x2m4q7ab_x7k2m4.png`. Nothing from the page or the call is in it. Only you can read the file. The engine never deletes saved files. While it writes one, the name starts with a dot and ends in `.part`. If the engine is killed at that moment, the `.part` file stays. A later save removes it once it is an hour old.

## Pages that need a login

If a site sends the tab to a page to sign in, the call gets 409 `login_required`. The tab stays open and the error has its `tabId`. Ask the user to sign in there, then repeat the call with `POST /tabs/{tabId}/navigate`.

The check is a rule of thumb. It looks at the address after the redirects. A path segment such as `login`, `signin`, `sso` or `auth` counts. So does a host that starts with `accounts.`, `login.`, `signin.`, `auth.` or `sso.`. A request for a path that ends in a sign-in word, such as `/login`, is a direct visit to a sign-in page and gets that page. If the requested host already starts with one of these prefixes, the host does not count. It misses a site that shows its login form without a redirect. If it is wrong for a page, send `"allowLogin": true`.

A site can also ask for a user name and password in a dialog of the browser (HTTP Basic authentication). The API can't fill in that dialog, so the call gets 502 `navigation_failed` with a message that says so.

## What the user must allow

Renaming and deleting a profile always waits for the user. There is no app yet that asks, so the engine started alone has the option `--approve`:

- `ask` is the default. The engine writes a line of the type `approval.request` to stdout and waits for an answer on stdin.
- `allow` allows everything without a question.
- `deny` refuses everything without a question.

The answer to a question is one line with the `requestId` from the request:

```json
{"type":"approval.resolve","id":"1","requestId":"<requestId of the question>","allow":true}
```

For each profile one question to rename it and one to delete it can be open. Another call of the same kind gets 409 `approval_pending`. Wait for the answer to the first one.

A question can be answered once. It ends without an answer after 120 seconds, when the client disconnects, when the profile is renamed or deleted in the meantime, when the token changes and when the engine stops. An answer that comes after that has no effect.

## Limits

- When there are 100 profiles, `POST /profiles` gets 429 `too_many_profiles`. A `profiles.create` line on stdin still works.
- A profile holds 20 tabs opened through the API. One more gets 429 `too_many_tabs`. A tab opened by a page counts too. If it is one too many, it is closed. It is also closed if the engine has closed the tab that opened it by then, for example after a `DELETE`. A tab that is still being opened for a call that has ended counts until it is closed.
- A tab closes after 30 minutes without a call on it. Listing the tabs is not a call on them.
- Calls on one tab run one after another. The time in `timeoutMs` includes the wait for the calls before it and the start of the browser.
- At most 2 captures take their picture or print at the same time, in all profiles together. The others wait and the wait counts towards their `timeoutMs`.
- When a call runs out of time, it gets 504 `timeout` and its tab is closed. If the call was still waiting for another one, the tab stays open and the error has its `tabId`.
- When the client disconnects, the page stops loading and a capture ends without a file. If the page does not stop within a second, its tab is closed. A tab that the call was about to open is closed.
- Closing a tab does not wait for the calls on it. They get 404 `tab_not_found`. The same happens when the user closes the tab, the page crashes or its browser ends.
- When the token changes, every call that is still open gets 401.

## Errors

Every error has this shape:

```json
{ "error": { "code": "tab_not_found", "message": "This tab does not exist or was closed. Open a new tab." } }
```

`error.tabId` is there when the call left a tab open. The one exception is the 401 after the token was changed during a call. The tab stays open but the answer has no `tabId`. List the tabs with the new token to find it. Use the code in a program. The wording of a message can change.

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
| 408 | `approval_timeout` | the user did not answer in 120 seconds |
| 409 | `name_taken` | another profile has this name |
| 409 | `login_required` | the site asks for a login, see above |
| 409 | `approval_stale` | the profile was renamed while the user was asked |
| 409 | `approval_pending` | the user is already being asked the same about this profile |
| 409 | `page_changed` | the tab went to another page during a capture |
| 413 | `too_large` | the body is larger than 1 MB or the headers are too large |
| 415 | `unsupported_media_type` | the body is not sent as `application/json` |
| 429 | `too_many_tabs` | the profile has 20 tabs open |
| 429 | `too_many_profiles` | there are 100 profiles |
| 500 | `internal` | something failed in the engine, its log has the details |
| 500 | `delete_incomplete` | the profile is gone but its folder could not be removed yet |
| 502 | `navigation_failed` | the page could not be loaded |
| 502 | `browser_launch_failed` | the browser of the profile did not start |
| 503 | `browser_missing` | the browser is not downloaded yet |
| 503 | `shutting_down` | the engine is stopping |
| 504 | `timeout` | the call ran out of time |

The message of `navigation_failed` has the name of the browser's error if there is one, for example `net::ERR_NAME_NOT_RESOLVED`. No message repeats a URL, a token or a value from the call.

## Log

The engine writes one line per call to stderr with the method, the pattern of the path, the status and the time in milliseconds. A call whose client went away has the status 499. URLs, names, tokens and headers are not logged.
