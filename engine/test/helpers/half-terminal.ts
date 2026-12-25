// Loaded before the command: the streams named in TEST_TERMINALS say that they are a terminal.
for (const name of (process.env.TEST_TERMINALS ?? '').split(' ')) {
  if (name === 'stdin' || name === 'stdout') Object.defineProperty(process[name], 'isTTY', { value: true })
}
