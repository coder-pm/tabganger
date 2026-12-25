#!/usr/bin/env node
// Old syntax and no static import, so that a Node.js of any age gets as far as the check.

var version = process.versions.node
var parts = version.split('.').map(Number)
var needsNew = process.argv[2] === 'start'

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

if (parts[0] < 20 || (parts[0] === 20 && parts[1] < 3)) {
  fail('Tabganger needs Node.js 20.3 or later. This is Node.js ' + version + '.')
} else if (needsNew && parts[0] < 24) {
  fail('The engine needs Node.js 24 or later. This is Node.js ' + version + '. `tabganger mcp` and `tabganger doctor` work with this version.')
} else {
  import('../dist/cli/main.js').catch(function (error) {
    // Only this file. Without a package the message would send the user the wrong way.
    var isNotBuilt = error && error.code === 'ERR_MODULE_NOT_FOUND' && /cli[\\/]main\.js' imported/.test(error.message)
    if (!isNotBuilt) throw error
    fail('The built files are missing. Run `npm run build` in the engine folder.')
  })
}
