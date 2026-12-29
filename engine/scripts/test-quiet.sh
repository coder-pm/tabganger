#!/bin/bash
# Runs all tests with a copy of the browser whose windows never come to the front.
set -euo pipefail

fail() {
  echo "test-quiet: $1" >&2
  exit 1
}

[ "$(uname -s)" = Darwin ] || fail "The quiet run is only for macOS."

engine="$(cd "$(dirname "$0")/.." && pwd)"
browsers="$engine/../.tabganger/browsers"
quiet="$engine/../.tabganger/browsers-quiet"
[ -d "$browsers" ] || fail "The browser is missing. Run \"npm run browser:install\" first."

if [ ! -d "$quiet" ] || [ "$browsers" -nt "$quiet" ]; then
  echo "Copying the browser"
  # It gets its name last, so a copy that was interrupted is made again.
  part="$quiet.part"
  rm -rf "$part" "$quiet"
  cp -R "$browsers" "$part"
  # Only the app itself. The helpers inside of it are apps too.
  plists="$(cd "$part" && find . -path '*.app/Contents/Info.plist' ! -path '*.app/*.app/*')"
  [ -n "$plists" ] || fail "There is no app in $browsers."
  while IFS= read -r plist; do
    plutil -replace LSBackgroundOnly -bool YES "$part/$plist"
  done <<<"$plists"
  mv "$part" "$quiet"
fi

cd "$engine"
TABGANGER_TEST_BROWSERS_DIR="$(cd "$quiet" && pwd)" TABGANGER_TEST_QUIET=1 exec npm test
