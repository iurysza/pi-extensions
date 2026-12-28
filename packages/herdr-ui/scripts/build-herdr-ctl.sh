#!/usr/bin/env bash
# Builds herdr-ctl. Usage: build-herdr-ctl.sh [output], default blood/dist/herdr-ctl. To install: build-herdr-ctl.sh ~/.local/bin/herdr-ctl
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/blood/dist/herdr-ctl}"
case "$out" in /*) ;; *) out="$PWD/$out" ;; esac

blood="$(command -v blood || true)"
[ -n "$blood" ] || blood="$HOME/.blood/bin/blood"
if [ ! -x "$blood" ]; then
  echo "error: no blood compiler on PATH or at ~/.blood/bin/blood. herdr-ctl is built from source with it." >&2
  exit 1
fi

mkdir -p "$(dirname "$out")"
# Renamed into place, so a herdr-ctl that is running is never written through. The compiler puts the file's name in the program, so it is built under its own.
tmp="$(mktemp -d "$(dirname "$out")/.herdr-ctl.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
(cd "$root/blood" && "$blood" build -o "$tmp/herdr-ctl")
mv -f "$tmp/herdr-ctl" "$out"
