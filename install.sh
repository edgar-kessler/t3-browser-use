#!/bin/sh
# Installs T3 Browser Use: downloads the program for this computer and runs its setup.
#   curl -fsSL https://raw.githubusercontent.com/edgar-kessler/t3-browser-use/main/install.sh | sh
# Inside a checkout of the repository it builds from source instead (needs cargo).
set -eu

REPO="edgar-kessler/t3-browser-use"
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo "")

if [ -n "$here" ] && [ -f "$here/server/Cargo.toml" ] && command -v cargo >/dev/null 2>&1; then
  echo "Building from source in $here/server …"
  cargo build --release --manifest-path "$here/server/Cargo.toml"
  exec "$here/server/target/release/t3-browser-use" setup "$@"
fi

os=$(uname -s)
arch=$(uname -m)
case "$os-$arch" in
  Darwin-arm64) target="aarch64-apple-darwin" ;;
  Darwin-x86_64) target="x86_64-apple-darwin" ;;
  Linux-x86_64) target="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64 | Linux-arm64) target="aarch64-unknown-linux-gnu" ;;
  *)
    echo "No ready-made program for $os $arch. Build it yourself:" >&2
    echo "  git clone https://github.com/$REPO && cd t3-browser-use && ./install.sh" >&2
    exit 1
    ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
url="https://github.com/$REPO/releases/latest/download/t3-browser-use-$target.tar.gz"
echo "Downloading $url …"
if ! curl -fsSL "$url" -o "$tmp/t3-browser-use.tar.gz"; then
  echo "Download failed. Is there a release yet? Build from source instead:" >&2
  echo "  git clone https://github.com/$REPO && cd t3-browser-use && ./install.sh" >&2
  exit 1
fi
tar -xzf "$tmp/t3-browser-use.tar.gz" -C "$tmp"
chmod +x "$tmp/t3-browser-use"
"$tmp/t3-browser-use" setup "$@"
