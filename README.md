# Tabganger

Everyone has a double somewhere. Yours lives in the menu bar. Log in to a site once and Tabganger lets your AI agents browse, capture and post there as you, from your own Mac.

## Status

Tabganger is in development. There is no release yet.

What works today from the source code. The tests of everything in this list run on Linux and macOS. Nothing has been tried on Windows yet.

- The engine. It keeps a ganger (a named browser profile) for each account. You log in by hand in a normal browser window.
- A local API that lets agents open and read pages, take full-page PNG or PDF captures, fill in forms and post in those profiles. A form or a post waits for your answer before it is sent.
- The engine in a terminal window, where you create profiles and answer its questions.
- The command `tabganger`, which starts the engine and checks with `tabganger doctor` why an agent can't reach it.
- A profile can run without a window as an option.
- A profile can run in the installed Google Chrome as an option.
- An MCP server, `tabganger mcp`, with five tools for an agent program and a sixth one that saves a page as a PDF or PNG file when you give it a folder.

[Connect an agent](docs/agents.md) says how to give an agent the tools. [Development](docs/development.md) says how to start the engine and [API](docs/api.md) describes the calls.

The source of the Mac app is in `app/`. It builds and starts on a Mac. Its windows have not been tried step by step yet.

## Planned for the first version

- The menu bar app for macOS 14 or later.
- The command `tabganger` as a package that you can install on macOS and Linux.
- Node.js 24 or later as a requirement. It is not bundled with the app.

## The name

Tabganger is tab plus doppelgänger. A doppelgänger is a person's double. Tabganger is yours in the browser.

## License

MIT. See [LICENSE](LICENSE).
