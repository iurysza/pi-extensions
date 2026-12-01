#!/usr/bin/env bash
# Start an isolated interactive Pi for the native tool replay live check.
#
#   scripts/live-replay-pi.sh            # run inside an hc terminal, read it with `hc read`
#
# Loads only pi-ext's tool presentation (tidy cards) and this package, against
# a throwaway Pi agent dir and a scratch workspace. agy keeps the real HOME so
# its login works. Deleted on exit.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
live="$HOME/.pi/agent"
sandbox="$(mktemp -d "${TMPDIR:-/tmp}/agy-replay-live.XXXXXX")"
trap 'rm -rf "$sandbox"' EXIT

mkdir -p "$sandbox/agent" "$sandbox/work"
install -m 600 "$live/auth.json" "$sandbox/agent/auth.json"
printf '{"theme":"dark","quietStartup":true}\n' > "$sandbox/agent/settings.json"
# AGY_LIVE_BRIDGE=none hides Pi's tools from agy so it uses its own native ones.
if [[ -n "${AGY_LIVE_BRIDGE:-}" ]]; then
  mkdir -p "$sandbox/agent/pi-agy-acp"
  printf '{"bridgeTools":"%s"}\n' "$AGY_LIVE_BRIDGE" > "$sandbox/agent/pi-agy-acp/config.json"
fi
printf 'alpha line one\nsecond line\nthird line with alpha\n' > "$sandbox/work/notes.txt"

cd "$sandbox/work"
PI_CODING_AGENT_DIR="$sandbox/agent" pi -ne \
  -e "$root/packages/pi-ext/extensions/tool-presentation/index.ts" \
  -e "$root/packages/pi-agy-acp/src/index.ts" \
  --model "${AGY_LIVE_MODEL:-agy/gemini-4-neon}" "$@"
