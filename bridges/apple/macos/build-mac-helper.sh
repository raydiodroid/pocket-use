#!/bin/sh
set -eu
case "${1:-}" in ""|--build-only) ;; *) echo 'Usage: build-mac-helper.sh [--build-only]' >&2; exit 2;; esac
[ "$#" -le 1 ] || exit 2
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
helper=${OPENPOCKET_HELPER:-"$HOME/.local/share/openpocket/bin/openpocket-mac"}
case "$helper" in /*) ;; *) echo 'Helper path must be absolute' >&2; exit 2;; esac
arch=${OPENPOCKET_ARCH:-$(uname -m)}
case "$arch" in arm64|x86_64) ;; *) exit 2;; esac
umask 077
mkdir -p "$(dirname "$helper")"
stage=$(mktemp -d "$(dirname "$helper")/.openpocket-build.XXXXXX")
trap 'rm -f "$stage/helper"; rmdir "$stage" 2>/dev/null || true' EXIT
swiftc -swift-version 5 -target "$arch-apple-macos14" -warnings-as-errors \
  "$root"/bridges/apple/*.swift "$root/bridges/apple/macos/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$root/bridges/apple/macos/Info.plist" -o "$stage/helper"
mv -f "$stage/helper" "$helper"
rmdir "$stage"
if [ "${1:-}" = --build-only ]; then echo "$helper"; exit 0; fi
node "$root/dsh-openpocket/build.mjs"
exec node "$root/dsh-openpocket/bin/openpocket-console.mjs" --helper "$helper"
