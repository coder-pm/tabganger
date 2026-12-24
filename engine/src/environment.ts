const REMOVED =
  /^(DEBUG(_.*)?|PWDEBUG|PW_.*|PLAYWRIGHT_.*|NODE_DEBUG(_NATIVE)?|NODE_OPTIONS|SSLKEYLOGFILE|CHROME_LOG_FILE|CHROME_HEADLESS|GOOGLE_API_KEY|GOOGLE_DEFAULT_CLIENT_(ID|SECRET))$/i

/**
 * Removes switches that a developer's shell may have set and that the engine and its child processes
 * would inherit. With DEBUG the browser library writes passwords, cookies and whole URLs to stderr,
 * which is the log. SSLKEYLOGFILE and CHROME_LOG_FILE make the browser write secrets to a file. The
 * others change how Node, the browser library or the browser behaves behind the engine's back. Must
 * run before the browser library is imported, because it reads them once.
 */
export function cleanEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) {
    if (REMOVED.test(name)) delete env[name]
  }
}
