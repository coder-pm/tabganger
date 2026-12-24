#!/bin/bash
# Builds build/Tabganger.app from the engine and the Mac app. Changes nothing else in the repository.
set -euo pipefail

fail() {
  echo "make-app: $1" >&2
  exit 1
}

[ "$(uname -s)" = Darwin ] || fail "The app can only be built on macOS."
command -v swift >/dev/null || fail "swift is missing. Install Xcode or its command line tools (xcode-select --install)."
command -v node >/dev/null || fail "node is missing. Install Node.js 24 or later from https://nodejs.org/."
command -v npm >/dev/null || fail "npm is missing. It comes with Node.js. Install Node.js 24 or later from https://nodejs.org/."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] ||
  fail "Node.js $(node --version) is too old. Install version 24 or later from https://nodejs.org/."

root="$(cd "$(dirname "$0")/.." && pwd)"
app="$root/build/Tabganger.app"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT

echo "Building the engine"
# In a copy, so that node_modules in the repository stays as it is.
cp -R "$root/engine/src" "$root/engine/package.json" "$root/engine/package-lock.json" \
  "$root/engine/tsconfig.json" "$root/engine/tsconfig.build.json" "$staging/"
(
  cd "$staging"
  npm ci --no-audit --no-fund
  npm run build
  # Again without the tools that are only needed to build.
  npm ci --omit=dev --no-audit --no-fund
)

echo "Building the app"
swift build -c release --package-path "$root/app" --product Tabganger
binary="$(swift build -c release --package-path "$root/app" --product Tabganger --show-bin-path)/Tabganger"
[ -f "$binary" ] || fail "The build made no program at $binary."

echo "Putting the app together"
version="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version' "$root/engine/package.json")"
identifier="$(sed -n 's/.*bundleIdentifier = "\([^"]*\)".*/\1/p' "$root/app/Sources/TabgangerCore/AppInfo.swift")"
[ -n "$identifier" ] || fail "AppInfo.swift has no bundle identifier."

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/engine"
cp "$binary" "$app/Contents/MacOS/Tabganger"
cp -R "$staging/dist" "$staging/node_modules" "$staging/package.json" "$staging/package-lock.json" \
  "$app/Contents/Resources/engine/"
cat >"$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>Tabganger</string>
  <key>CFBundleIdentifier</key>
  <string>$identifier</string>
  <key>CFBundleName</key>
  <string>Tabganger</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$version</string>
  <key>CFBundleVersion</key>
  <string>$version</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

# Signed for this Mac only.
codesign --force --deep --sign - "$app"
echo "Built $app"
