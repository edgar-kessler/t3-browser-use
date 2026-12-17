#!/bin/sh
# Zip the extension for the Chrome Web Store: the same files, without the `key` that pins the id
# of the unpacked extension (the store assigns its own).
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/dist"
rm -rf "$out/extension" && mkdir -p "$out/extension"
cp -R "$root/extension/." "$out/extension/"
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  const m = JSON.parse(fs.readFileSync(f, "utf8"));
  delete m.key;
  fs.writeFileSync(f, JSON.stringify(m, null, 2) + "\n");
' "$out/extension/manifest.json"
rm -f "$out/extension/icons/icon.svg"
version=$(node -p 'require(process.argv[1]).version' "$out/extension/manifest.json")
(cd "$out/extension" && zip -qr "../t3-browser-use-extension-$version.zip" .)
echo "$out/t3-browser-use-extension-$version.zip"
