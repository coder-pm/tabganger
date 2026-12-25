import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/'] },
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // A forgotten await can lose a browser close and with it the user's login.
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', name: ['test', 'suite'], package: 'node:test' }] },
      ],
    },
  },
  {
    // It picks the command on versions of Node.js that are too old for the engine.
    files: ['src/cli/main.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: '^(?!node:)', message: 'This file imports only modules of Node.js. Load the rest with await import().' }] },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: 'ImportExpression[source.value!="./start.ts"][source.value!="./doctor.ts"][source.value!="./mcp.ts"]', message: 'This file loads only ./start.ts, ./doctor.ts and ./mcp.ts.' },
      ],
    },
  },
  {
    // It runs next to the agent, where Node.js can be too old for the engine.
    files: ['src/client/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: '^(?!node:|\\./|@modelcontextprotocol/server(/stdio)?$|zod$)', message: 'The client imports only its own files, modules of Node.js, the MCP SDK and zod.' }] },
      ],
    },
  },
)
