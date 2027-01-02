# Development

The engine is a Node.js program in `engine/`. It opens browser profiles, keeps their list, reports its state and has an HTTP API for agents. [API](api.md) describes the calls that exist so far. [Connect an agent](agents.md) describes the MCP server, `tabganger mcp`. The source of the Mac app is in `app/`. It is meant to start the engine and show it in the menu bar. It builds and starts on a Mac. Its windows have not been tried step by step yet.

The tests of the engine run on Linux and macOS. Nothing has been tried on Windows yet.

## Install

You need Node.js 24 or later. Run the commands on this page in the `engine/` folder. The section about the Mac app names its own folders.

```sh
npm install
npm run browser:install
```

The second command downloads the Chromium build that the engine needs. It goes into `.tabganger/browsers` at the top of the repository.

## Run the engine alone

```sh
npm start
```

This starts the engine in standalone mode with `.tabganger/` as its data folder. It reads commands from the terminal, one JSON object per line. Its answers go to stdout and its log goes to stderr. The API is at `http://127.0.0.1:7717/v1`. Use `npm start -- --port 7718` for another port.

Create a profile:

```json
{"type":"profiles.create","id":"1","name":"work"}
```

The command takes `"browser":"chrome"` for a [profile in Google Chrome](#run-a-profile-in-google-chrome). The answer has the id of the new profile. Use it to open the browser window:

```json
{"type":"profile.open","id":"2","profileId":"<id of the profile>"}
```

Some calls of the API wait for the user, for example before a form is sent. The engine then writes a line of the type `approval.request` to stdout. Its `summary` shows what the user has to know. Answer within 120 seconds (or less in a wait, see [Waiting](api.md#waiting)), or within the time that the call names in `approvalTimeoutMs`, with the `requestId` of that line and with `true` or `false`:

```json
{"type":"approval.resolve","id":"3","requestId":"<requestId of the question>","allow":true}
```

With `npm start -- --approve=allow` or `--approve=deny` the engine answers by itself. To let forms go out of one profile without a question, type `profile ask work off` at the [prompt of the terminal](#run-the-engine-in-a-terminal-with-a-prompt). The engine alone has no such prompt and takes this line:

```json
{"type":"profiles.update","id":"4","profileId":"<id of the profile>","askBeforeSubmit":false}
```

The same command takes `headless`, which is `true` for a [profile without a window](#run-a-profile-without-a-window). It needs at least one of the two fields.

There is an example of every message in `engine/test/fixtures/protocol/`. Press Ctrl+C to stop the engine. It closes its browsers first.

At its start the engine removes debug switches such as `DEBUG`, `NODE_OPTIONS`, `SSLKEYLOGFILE` and every variable that begins with `PLAYWRIGHT_` or `PW_` from its environment. With `DEBUG=pw:*` the browser library would write passwords and cookies to the log. The full list is in `engine/src/environment.ts`.

An unknown option such as `node src/main.ts --help` prints the list of options.

## Run the engine in a terminal with a prompt

`tabganger start --foreground` runs the same engine for a person: it prints text, asks its questions there and takes short commands. The background engine is not built yet, so plain `tabganger start` only says so. There is no installed command yet. Run it from the sources:

```sh
npm run tabganger -- start --foreground --data-dir ../.tabganger
```

After `npm run build` the same command is `node bin/tabganger.js start --foreground`. `tabganger help` prints the options and `tabganger --version` the version.

| Option | What it does |
|---|---|
| `--data-dir <folder>` | Uses this data folder. Without it the engine takes the one in [The data folder](#the-data-folder). |
| `--port <n>` | Opens the API on this port and not on 7717. |
| `--default-profile <name>` | Uses this profile for a [capture](api.md#captures) that names none. When there is no such profile, the start ends with exit code 1. |
| `--capture-dir <folder>` | Saves captures in this folder and not in `~/Pictures/Tabganger`. The start makes it when it is missing. When it can't be written, the start ends with exit code 1. |
| `--verbose` | Shows every line of the log. Without it only warnings and errors are printed, on stderr. |

It needs a terminal for its input and its output. It has no option that answers questions by itself or turns the sandbox of the browser off. When another engine uses the data folder, the start says so and waits up to 15 seconds for it to end. `stop` and Ctrl+C work during that time. When the port can't be opened, the start ends with exit code 1. The start prints the data folder, the address of the API and the path of the token file. It never prints the token. Only the line `token show` does. The start warns when the data folder lies inside a folder with a `.git`, as `.tabganger/` does, because an agent that works in that project can read the logins.

When the browser is missing, its download starts by itself. A line is printed for every ten percent.

Type one of these lines and press Enter:

| Line | What it does |
|---|---|
| `help` | Lists these lines. |
| `status` | Prints the version, the address, the state of the browser, the profiles and the open questions. |
| `profile list` | Prints the profiles with their state. |
| `profile create <name>` | Creates a profile. The name may hold spaces. |
| `profile create-chrome <name>` | Creates a profile that runs in the Google Chrome of this computer. See [Run a profile in Google Chrome](#run-a-profile-in-google-chrome). |
| `profile open <name>` | Opens its window, so that you can log in by hand. |
| `profile close <name>` | Closes its tabs and its browser. |
| `profile headless <name> on`, `profile headless <name> off` | Runs the profile without a window when an agent needs it, or with one again. See [Run a profile without a window](#run-a-profile-without-a-window). |
| `profile ask <name> off`, `profile ask <name> on` | Lets forms and posts of the profile go out without a question, or asks again. An upload of a file always asks. It counts from the next call and stays after a restart. |
| `profile rename <name> to <new name>` | Gives the profile another name. Agents have to use the new one. |
| `profile delete <name>` | Deletes the profile with its logins after you have typed its name again. |
| `default <name>`, `default none` | Sets the profile for a capture that names none, or takes it away. |
| `captures <folder>`, `captures default` | Saves captures in this folder, or in `~/Pictures/Tabganger` again. A path that is not absolute begins in the folder where you started the engine. A folder with the name `default` is typed `./default`. The path can stand in quotes or have a backslash before a blank, as a terminal writes a folder that you drag into it. |
| `port <number>` | Moves the API to another port. When it can't be opened, the API stays where it was. |
| `token show` | Prints the token. It stays in the window until you clear the window. |
| `token new` | Makes a new token after you have typed the line again. |
| `log` | Prints the path of the [activity log](api.md#activity-log) and its last ten lines. |
| `browser install` | Tries the download of the browser again. |
| `show <n>` | Puts question n on the screen, in full. |
| `allow <n>`, `deny <n>` | Answers question n, which must be the one on the screen. |
| `stop` | Stops the engine, the same as Ctrl+C. The end of the input does it too. |

The prompt does not wait for a command before it takes the next line. Of several lines with `captures` the last one decides, also while the folder of an earlier one is still being checked. The prompt names each folder that a later line has replaced once its check ends. It checks at most two folders at a time. A further line with another folder waits until one of the two checks has ended and reads `Two folders are still being checked. This line waits for one of them. If neither answers, stop Tabganger and start it again.` A line with a folder that is being checked already gets the result of that check. When neither of the two folders answers, no further folder can be set until Tabganger is started again. When the check of a `captures` line has still not ended three seconds after everything else has stopped, or eight seconds after the stop, Tabganger ends itself with a kill (`SIGKILL`). When the folder of `--capture-dir` does not answer, the start waits for it. `stop` or Ctrl+C then ends Tabganger with a kill after eight seconds. The port, the default profile and the folder for captures hold until the engine stops. The start options give the same at the start. The id of a profile can stand in place of its name.

When both names in `profile rename` hold the word `to`, more than one profile can fit the line. Nothing is renamed then and the terminal prints the ids to choose from. The word `none` behind `default` always means no profile. A profile with that name is set by its id, which `default none` prints.

`profile delete` and `token new` ask for a second line. It is refused in the first second, so that two lines pasted together change nothing. Any other line ends the question and is not run, except `stop`, `show`, `allow` and `deny`. The question also ends after 60 seconds. A question of an agent that comes in the meantime is printed after that. For a profile that you named by its id, the second line of `profile delete` is the id or the name.

A new token ends the calls that run. An agent that reads the token file gets the new one at its next call. An agent that was given the token itself needs the new one. A container has to be started again, because its mount still shows the old file.

A browser that does not end within 3 seconds of a close is ended by the engine. What the browser had written by then is kept. A cookie that a site set in the last half minute before the browser ended, or before it stood still, can be missing at the next start.

### Run a profile without a window

`profile headless work on` sets the profile `work` to run without a window. When an agent needs the browser of the profile, the engine then starts it without one. `profile headless work off` turns that off. A change counts from the next start of the browser. A new profile runs with a window. An agent can see the setting and can't change it.

To log in, open the profile, log in by hand and close it again:

```
profile open work
profile close work
```

`profile open` always gives a window. If the browser runs without one at that moment, the engine closes it with the tabs of agents and starts it again with a window. The terminal says how many tabs were closed. The browser stays open until you close the profile. Each tab that an agent opens in it gets a window of its own. The next start for an agent is without a window again. Without a login the profile works too and is logged out everywhere.

When an agent comes to a login or to a check such as a CAPTCHA in a profile without a window, nobody can see the page. The engine waits up to 8 seconds, because many checks pass by themselves. Then the call ends. The agent is told to ask you to open the profile in a window, to log in or to pass the check there and to close the profile again. After that it opens the page again.

A check inside a page, such as a box to tick in a form, can't be done without a window and comes again with the page. Leave the profile open in a window while the agent works on such a page. Do the same for a site whose check comes back each time.

A site that looks closely can still tell a browser without a window from one with a window. The engine does not hide that the browser is automated and a site can still ask for a check.

The browser reports the same user agent as with a window. The engine reads it from the browser itself: at the first start without a window it starts the browser once more for a moment. It does this once for each kind of browser, its own and Google Chrome, and once more after Chrome has updated itself. When that fails, the log has a warning, the profile starts all the same and sites see `HeadlessChrome` in the user agent. The next start tries again. One failure is different. A Google Chrome that gives no answer in that moment is not started a second time and the call says that Chrome did not answer.

This still differs from a browser with a window:

- A shared worker sees no architecture, no bitness and no full version in the detailed client hints (`navigator.userAgentData.getHighEntropyValues`).
- A page that asks for a permission such as notifications or the location gets no answer from a person. The request ends at once without the permission and nothing is stored in the profile. What you allowed or refused for a site in a window does not count here either: the page is told that nobody has decided yet.
- A tab that a link opens without a tie to its page (a plain link with `target="_blank"`, `noopener` or `noreferrer`) sends its first request with empty detailed client hints when the site has asked for them. The next request of that tab has them.
- The screen is 1440 by 900 at scale 1 on every computer.
- There is no sound.

Measured on Linux only, with the browser build that Tabganger downloads.

On Linux without a screen you can also start the engine under `xvfb-run -a -s "-screen 0 1440x900x24 -noreset"`, which runs every profile in a window that nobody sees and is the same browser as with a window. Keep `-noreset`. Without it the display starts over when its last window closes, and a browser that starts in that moment fails with 502 `browser_launch_failed`.

### Run a profile in Google Chrome

The browser of Tabganger is a copy of Chrome for Testing. A site can see that in the brand of the browser, which says `Chromium` where most browsers say `Google Chrome`. A profile can run in the Google Chrome that is installed on the computer instead:

```
profile create-chrome work
```

The profile keeps its data in the data folder of Tabganger, like every other profile. It never reads or changes a profile of your own Chrome. Its crash reports stay in the folder of the profile too. You log in to it by hand in its own window. Tabganger never installs, updates or removes Chrome.

The kind of browser is chosen when the profile is made and can't be changed afterwards. An agent can see it in the list of profiles and can't make such a profile.

Know this before you use it:

- Chrome has to be at its usual place: `/Applications/Google Chrome.app` on macOS, `/opt/google/chrome` on Linux. Without it the profile does not start and the call says so.
- Chrome can show a bar in the window that warns of a command-line switch. Tabganger does not hide it.
- On a Mac the Dock shows a second Chrome while the profile runs. A click on Chrome in the Dock or a link from another program can open in the window of the profile.
- Policies and extensions that a company sets for Chrome apply to the profile too. When a policy keeps Chrome from answering Tabganger, the start ends after 20 seconds at the latest and the call says so, if it has that much time. A start without a window that first has to ask Chrome what it is can take 15 seconds more. When Chrome updates itself while it is asked and has answered, it is asked once more, which can take another 15 seconds. A start in which Chrome did not answer ends there and has to be tried again. A first start of Chrome on a slow computer can pass these limits too, so the message says to try once more. Tabganger does not get around a policy.
- Chrome updates itself. The profile runs in the new version from its next start.
- The cookies of the profile are not protected by the Keychain. That is the same for every profile of Tabganger.
- A site can still find out that the browser is automated. Only the brand is that of Google Chrome.

The tests of this option run in the Google Chrome of Linux and of macOS.

### What the browser sends by itself

A browser that Tabganger starts sends a few requests to Google, as every Chromium browser does. Tabganger reads none of them.

| Request | Host | When |
|---|---|---|
| Update check | `update.googleapis.com` | at the start of the browser and about a minute later |
| Dictionary for spell checking | `redirector.gvt1.com` | at the first text field of a new profile, and again at each start until the download has worked |
| Lookup whether a login is known from a leak | `passwordsleakcheck-pa.googleapis.com` | after a form with a password was sent |

The update check keeps parts of the browser current, among them the list of revoked certificates.

One more request is turned off. At a page with fields, a Chromium browser asks `content-autofill.googleapis.com` what each field is for and sends numbers that stand for the form and its fields. After some forms are sent it also reports to the same host. Tabganger starts the browser with an address on your own computer for both, at a port that the browser refuses to connect to, so neither leaves the browser. The price: where the browser recognised a form only with the answer of that service, it no longer offers a saved address. In our measurements that was a form with only two address fields and a form whose fields have no labels. Forms with clearly labelled fields were filled as before. Saved logins were not measured.

This was measured on Linux with the browser that Tabganger downloads. Google Chrome as the browser of a profile can send more. That was not measured.

### Questions in the terminal

Each question has a number that counts up from 1. One question is on the screen at a time and the others wait. A line names each one that waits, with its profile, its site and the time at which it ends. `allow` is refused in the first second after a question was printed, so that two lines pasted together can't allow a question that nobody has read. `deny` works at once.

Text from a page or an agent stands behind `  | `. The terminal's own words never do. The name of a profile stands inside a sentence only when it holds nothing but the letters `a` to `z`, small or capital, digits, `.`, `-` and `_`. Any other name gets a line of its own behind `  | `. The host of an address may also hold `:`, `[` and `]` there. A field that the page has made itself is called `an element of the page` and its name stands below. Characters that can't be seen are printed as marks, for example `[ESC]` or `[U+202E]`. `⏎` is a line break. More than eight spaces in a row and more than two empty lines in a row become a mark with their number.

Fields that the page shows and fields that the agent wrote are printed in full, as far as the engine sent them. A hidden field that the agent did not write is cut after 300 characters. `show <n>` prints all of it. When something is missing, the line above the answer says so.

After `allow` the engine checks the page once more. The engine does not send the form or the post if the page has changed. Then the agent is told and this window shows nothing.

The first answer to a question counts. A second line for it changes nothing and the terminal says so.

The lines are wrapped for the width that the window has when they are printed, up to 100 characters. When you make the window narrower afterwards, the terminal wraps them again. A part of a text from a page can then stand at the start of a line without `  | `.

Ctrl+S holds the output of a terminal. From the next line that Tabganger prints, the whole engine then waits: calls of agents get no answer, questions do not run out and the engine does not stop on a signal. Ctrl+Q lets it go on and nothing is allowed in the meantime.

A program that can type into this terminal can do everything that this prompt can. It can answer a question, delete a profile, turn the questions of a profile off for good and make a new token.

## Run the MCP server

`tabganger mcp` serves five tools for an agent on stdin and stdout. With `--capture-dir` it serves a sixth one, `capture`. An agent program starts it. After `npm run build` the command is `node bin/tabganger.js mcp`. From the sources it is `node src/cli/main.ts mcp`. Do not use `npm run` for it, because npm prints lines on stdout. It needs Node.js 20.3 or later, or 24 or later from the sources. [Connect an agent](agents.md) describes its options, its variables and the tools.

`npm run site` starts the test site on port 7727 with a small forum to try an agent on. The forum is at `http://127.0.0.1:7727/forum`.

## Check the way to the engine

`tabganger doctor` says why an agent can or can't reach the engine. Run it where the agent runs, for example in its container. It works with Node.js 20.3 or later:

```sh
npm run tabganger -- doctor
```

After `npm run build` the same command is `node bin/tabganger.js doctor`. It has no options. These variables tell it where the engine is:

| Variable | What it holds |
|---|---|
| `TABGANGER_URL` | The address of the API without a path, for example `http://host.docker.internal:7717`. Without it the address is `http://127.0.0.1:7717`. |
| `TABGANGER_TOKEN_FILE` | The full path of a file with the token. |
| `TABGANGER_TOKEN` | The token itself. |

The token comes from the first of these sources that is set:

1. the file in `TABGANGER_TOKEN_FILE`
2. `TABGANGER_TOKEN`
3. `api-token` in the default [data folder](#the-data-folder) of this computer, only when the address is `127.0.0.1` or `localhost`

A variable that is set and can't be used is an error, also when it is empty. The next source is not tried then. An engine that runs with `--data-dir` keeps its token in that folder, so name the file in `TABGANGER_TOKEN_FILE`.

The command checks the address, the token, the name of the host, the port, the program that answers there and whether it accepts the token. It prints a line for each and stops at the first that fails, with what to do. The first call goes out without the token, so that another program on this port does not get it. The command never prints the token.

The engine listens only on `127.0.0.1`, so the name `localhost` is taken as that address and is not looked up. For any other name the command prints up to three of its addresses.

When something takes the connection and closes it without an answer, the command says that Tabganger may not be running behind a port that is passed on. When another program answers, it says that this program may have seen the token and how to replace it. When the engine refuses the token, the command says where the path of the right token file is printed. In a container it says to restart the container if you replaced the token.

When all is well it prints the version of the engine and its own, the state of the browser and the names of the profiles. It warns when the two versions differ. In a container it also warns when there is a Docker socket and when the folder of the token file also holds the profiles. The exit code is 0 when the engine accepted the token, 1 when a check failed and 2 when the command got an option or a word after it.

## The data folder

`.tabganger/` is in `.gitignore`. It holds:

- `profiles.json`, the list of profiles
- `profiles/`, one browser folder per profile, with its cookies, its logins and the crash reports of its browser
- `browsers/`, the downloaded Chromium
- `api-token`, the token of the API, created at the first start and readable only by you
- `activity.log`, one line for each thing that was done in a profile, readable only by you. [API](api.md#activity-log) says what is in it. `activity.log.1` is the part before it.
- `engine.lock.db`, which stops a second engine from using the same folder
- `engine.pid`, the process id of the running engine
- `tmp/`, partial browser downloads, captures in progress and the browser's own copies of files you download, emptied at each start
- `tmp/uploads/`, the private copies of uploaded files, removed when their tab closes and when the engine starts and stops

With `--data-dir` you can pick another folder. `npm start` sets it to `.tabganger/`. Without the option the engine uses `~/Library/Application Support/Tabganger` on a Mac. On Linux it uses `$XDG_DATA_HOME/tabganger` when that variable holds an absolute path and `~/.local/share/tabganger` otherwise.

The engine sets its permissions to 0700 and empties `tmp/` in it, so it only takes a folder that is missing, empty or its own. A folder counts as its own when it holds `engine.lock.db` or `profiles.json`. Any other folder is refused and stays as it was. A token file, a `browsers` folder and `.DS_Store` may be there before the first start. The engine also refuses a data folder in which one of its own files or folders is a symbolic link. To keep the browser somewhere else, use `--browsers-dir`.

Anyone who can read `profiles/` can use the logins in it. To start over, stop the engine and delete `.tabganger/`.

## Tests

```sh
npm test
```

The command runs two test files at once. More at once makes tests fail that have a time limit, because each file starts its own browsers. To change the number, run the command of the script in `package.json` yourself with another `--test-concurrency`.

| Command | What it runs |
|---|---|
| `npm run test:unit` | rules and messages, without a browser |
| `npm run test:smoke` | the real engine process |
| `npm run test:e2e` | a real browser against a small test site on 127.0.0.1 |
| `node --test test/unit/names.test.ts` | one file |

The smoke and end-to-end tests open browser windows. No test visits a real site.

The browser of a test can resolve only `localhost` and names that end in `.localhost`. It also reaches `127.0.0.1`. It uses no proxy of the computer. A test can answer for another host with a route. When no route answers, the page gets an error. The requests that the browser makes by itself get the same error. A page that gives an address as a number to a WebRTC connection can still send packets there. No test does that.

The tests of the `tabganger` command as it is built are not part of `npm test`, because they need the built files. This builds first and then runs them:

```sh
npm run test:built
```

`test/built/mcp.built.js` runs `doctor` and calls the tools of the built MCP server against a small server that plays the engine. It is plain JavaScript and runs on Node.js 20 too, with `node test/built/mcp.built.js` after a build.

Another one runs the command in a terminal that the `script` program of Linux makes. It is skipped on other systems and when `script` is missing.

These environment variables change a run:

- `TABGANGER_TEST_BROWSERS_DIR` is the folder with the browser, if it is not `.tabganger/browsers`.
- `TABGANGER_TEST_NO_SANDBOX=1` turns the browser sandbox off. Some containers need it.
- `TABGANGER_TEST_DOWNLOAD=1` also tests the browser download, which is skipped by default.
- `TABGANGER_TEST_QUIET=1` skips the ten tests that need a browser window with the focus. `npm run test:quiet` sets it, see [Run the tests beside your work on a Mac](#run-the-tests-beside-your-work-on-a-mac).
- `TABGANGER_TEST_CAPTURE_ARGS` adds arguments to the browser of the capture tests, for example `--force-device-scale-factor=2`.
- `TABGANGER_TEST_CHROME` also runs the tests in the installed Google Chrome. `1` is its usual place, any other value is the path of the file.
- `TABGANGER_TEST_FOCUS=1` also tests on a Mac that the work of an agent leaves the app in front where it is. The test puts Finder in front and ends with the browser in front, so it moves the focus of the computer that it runs on. It is skipped by default and on other systems.

When `test/e2e/capture-size.test.ts` finds a wrong colour in the picture of a whole page, it keeps the picture in the temporary folder of the system and names the file.

Two tests use a program that you can install in addition:

- `convert` from ImageMagick reads the PNG files. Without it the comparison with a second PNG reader is skipped.
- `pdftotext` from poppler reads the PDF files. Without it the check of the text in a PDF is skipped.

In a Linux container without a display, use `xvfb-run`:

```sh
TABGANGER_TEST_NO_SANDBOX=1 xvfb-run -a -s "-screen 0 1440x900x24 -noreset" npm test
```

Keep `-noreset`. Without it the display starts over each time its last window closes, and now and then a test fails because its browser could not start.

### Run the tests beside your work on a Mac

On a Mac browser windows of the tests come to the front and take the keyboard from what you are doing. This command runs the same tests as `npm test` and leaves the app in front where it is:

```sh
npm run test:quiet
```

It uses a copy of the browser, `.tabganger/browsers-quiet`. In the copy the `Info.plist` of the app says `LSBackgroundOnly`, so macOS never brings its windows to the front. The browser in `.tabganger/browsers` stays as it is. The command makes the copy at the first run and again after a new browser was installed. It only works on macOS.

Ten tests of `test/e2e/frame-focus.test.ts` need a browser window that has the focus. They are skipped in a quiet run. The run that counts is `npm test`.

## Check and build

```sh
npm run check
npm run build
```

`check` runs the TypeScript compiler and ESLint. `build` writes plain JavaScript to `dist/`. During development Node runs the TypeScript sources directly, so no build is needed.

## The Mac app

The app builds and starts on a Mac, with Xcode or with the Command Line Tools alone. Its windows have not been tried step by step yet. The tests of its core, `TabgangerCore`, run on macOS.

It is a Swift package in `app/` for macOS 14 or later and needs Swift 5.9 or later. `TabgangerCore` holds everything that can be tested without a window. `Tabganger` holds the menu, the windows, the notifications and the Keychain. It is only built on a Mac.

To run the app from the sources, install the engine as described above. Then run this in the `app/` folder:

```sh
TABGANGER_ENGINE="$PWD/../engine/src/main.ts" swift run Tabganger
```

`TABGANGER_ENGINE` is the path of the engine's main script. A binary started this way is not an app bundle, so it shows no notifications and can't launch at login.

To build the app bundle, run this at the top of the repository:

```sh
scripts/make-app.sh
open build/Tabganger.app
```

The script builds the engine and the app, puts both into `build/Tabganger.app` and signs it for this Mac only. After each new build macOS may ask again whether the app may read its token from the Keychain.

Both ways use the same data folder, `~/Library/Application Support/Tabganger`, so only one of them can run at a time. The app does not touch `.tabganger/`. The engine's log is `~/Library/Logs/Tabganger/engine.log`.

Run the tests of the core in the `app/` folder:

```sh
swift test
```

They need Node.js 24 or later on the `PATH` and the installed engine, because some of them start it. They also need Xcode. With the Command Line Tools alone the app builds and the tests do not, because the test library `XCTest` comes with Xcode.
