# Development

The engine is a Node.js program in `engine/`. It opens browser profiles, keeps their list, reports its state and has an HTTP API for agents. [API](api.md) describes the calls that exist so far. The source of the Mac app is in `app/`. It is meant to start the engine and show it in the menu bar. It has not been compiled or run on a Mac yet.

The engine and its tests have only been run on Linux so far, with the sandbox of the browser off. They have not been run on macOS yet.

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

The answer has the id of the new profile. Use it to open the browser window:

```json
{"type":"profile.open","id":"2","profileId":"<id of the profile>"}
```

Some calls of the API wait for the user, for example before a form is sent. The engine then writes a line of the type `approval.request` to stdout. Its `summary` shows what the user has to know. Answer within 120 seconds, or within the time that the call names in `approvalTimeoutMs`, with the `requestId` of that line and with `true` or `false`:

```json
{"type":"approval.resolve","id":"3","requestId":"<requestId of the question>","allow":true}
```

With `npm start -- --approve=allow` or `--approve=deny` the engine answers by itself. To let forms go out of one profile without a question, turn its setting off:

```json
{"type":"profiles.update","id":"4","profileId":"<id of the profile>","askBeforeSubmit":false}
```

There is an example of every message in `engine/test/fixtures/protocol/`. Press Ctrl+C to stop the engine. It closes its browsers first.

At its start the engine removes debug switches such as `DEBUG`, `NODE_OPTIONS`, `SSLKEYLOGFILE` and every variable that begins with `PLAYWRIGHT_` or `PW_` from its environment. With `DEBUG=pw:*` the browser library would write passwords and cookies to the log. The full list is in `engine/src/environment.ts`.

An unknown option such as `node src/main.ts --help` prints the list of options.

## The data folder

`.tabganger/` is in `.gitignore`. It holds:

- `profiles.json`, the list of profiles
- `profiles/`, one browser folder per profile, with its cookies and logins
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

| Command | What it runs |
|---|---|
| `npm run test:unit` | rules and messages, without a browser |
| `npm run test:smoke` | the real engine process |
| `npm run test:e2e` | a real browser against a small test site on 127.0.0.1 |
| `node --test test/unit/names.test.ts` | one file |

The smoke and end-to-end tests open browser windows. No test visits a real site.

These environment variables change a run:

- `TABGANGER_TEST_BROWSERS_DIR` is the folder with the browser, if it is not `.tabganger/browsers`.
- `TABGANGER_TEST_NO_SANDBOX=1` turns the browser sandbox off. Some containers need it.
- `TABGANGER_TEST_DOWNLOAD=1` also tests the browser download, which is skipped by default.

Two tests use a program that you can install in addition:

- `convert` from ImageMagick reads the PNG files. Without it the comparison with a second PNG reader is skipped.
- `pdftotext` from poppler reads the PDF files. Without it the check of the text in a PDF is skipped.

In a Linux container without a display, use `xvfb-run`:

```sh
TABGANGER_TEST_NO_SANDBOX=1 xvfb-run -a -s "-screen 0 1440x900x24" npm test
```

## Check and build

```sh
npm run check
npm run build
```

`check` runs the TypeScript compiler and ESLint. `build` writes plain JavaScript to `dist/`. During development Node runs the TypeScript sources directly, so no build is needed.

## The Mac app

The app has not been compiled or run on a Mac yet. Only its core, `TabgangerCore`, has been built and tested, on Linux.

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

They need Node.js 24 or later on the `PATH` and the installed engine, because some of them start it.
