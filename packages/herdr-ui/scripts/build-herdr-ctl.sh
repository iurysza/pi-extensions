#!/usr/bin/env bash
# Builds the native herdr-ctl. Usage: build-herdr-ctl.sh [output], default blood/dist/herdr-ctl.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/blood/dist/herdr-ctl}"
case "$out" in /*) ;; *) out="$PWD/$out" ;; esac

blood="$(command -v blood || true)"
[ -n "$blood" ] || blood="$HOME/.blood/bin/blood"
if [ ! -x "$blood" ]; then
  echo "error: no blood compiler on PATH or at ~/.blood/bin/blood. The JavaScript herdr-ctl works without it." >&2
  exit 1
fi

mkdir -p "$(dirname "$out")"
(cd "$root/blood" && "$blood" build -o "$out")
