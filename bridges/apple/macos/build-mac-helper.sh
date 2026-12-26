#!/bin/sh
set -eu
case "${1:-}" in ""|--build-only) ;; *) echo 'Usage: build-mac-helper.sh [--build-only]' >&2; exit 2;; esac
[ "$#" -le 1 ] || exit 2
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
helper=${POCKET_USE_HELPER:-"$HOME/.local/share/pocket-use/bin/pocket-use-mac"}
case "$helper" in /*) ;; *) echo 'Helper path must be absolute' >&2; exit 2;; esac
arch=${POCKET_USE_ARCH:-$(uname -m)}
case "$arch" in arm64|x86_64) ;; *) exit 2;; esac
umask 077
mkdir -p "$(dirname "$helper")"
stage=$(mktemp -d "$(dirname "$helper")/.pocket-use-build.XXXXXX")
trap 'rm -f "$stage/helper"; rmdir "$stage" 2>/dev/null || true' EXIT
swiftc -swift-version 5 -target "$arch-apple-macos14" -warnings-as-errors \
  "$root"/bridges/apple/*.swift "$root/bridges/apple/macos/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$root/bridges/apple/macos/Info.plist" -o "$stage/helper"
/usr/bin/codesign --force --sign - "$stage/helper"
mv -f "$stage/helper" "$helper"
rmdir "$stage"
if [ "${1:-}" = --build-only ]; then echo "$helper"; exit 0; fi
node "$root/dsh-pocket-use/build.mjs"
exec node "$root/dsh-pocket-use/bin/pocket-use-console.mjs" --helper "$helper"
