# agy native tool replay

Status: built, live-checked on agy 1.5.21. Package: `packages/pi-agy-acp`, code in `src/replay/`.

agy runs its own tools (read, edit, write, shell, web search, todos). Pi shows each one as a real Pi tool card, like the Claude provider and pi-cursor-sdk do. Replay is display only. It never runs a tool, writes a file or changes Pi state.

## How a card is made

1. agy sends a `tool_call` frame. The provider adds a `toolCall` block to the open assistant message. The card shows as running.
2. agy sends the `tool_call_update` frame (`completed` or `failed`). The provider stores the recorded result under the call id.
3. When every card in the message has a result, the message ends with `toolUse`. Pi "executes" each card by asking for the recorded result. Nothing real runs.
4. Pi calls the provider again with the tool results. The provider re-attaches to the still running agy turn (`roundTrips.track` plus `driver.reentry()`, the same path bridged calls use). No new prompt goes to agy.

Text and thinking that arrive while a card runs land after it, in order. Two parallel calls end the message once, after the last one finishes.

## Card mapping (agy 1.5.21)

agy exposes six native tools over ACP. Captured frames are in `tests/fixtures/native-frames/`.

| agy tool | Pi card | Notes |
| --- | --- | --- |
| `read_file` | `read` | The `Showing lines` header and `N:` prefixes are stripped. A partial read gets Pi's continue hint. |
| `edit_file` | `edit` | Args become `edits[{oldText,newText}]` from `Target` and `Replacement`. The inline diff comes from agy's `diff` content block, else from the pair. |
| `write_file` | `write` | Content comes from the call args. |
| `run_command` | `bash` | Output is the text after `Command output:`. A non-zero `exit_code` fails the card, although agy reports it as `completed`. Searches and listings use this tool too, so they show as `bash`. |
| `search_web` | `agy` | Neutral card, summary is the query. |
| `update_steps` | `agy` | Neutral card, expanded view lists the steps. |
| `call_mcp_tool` and unknown names | `agy` | Neutral card titled with the server and tool, or the tool name. |

The built-in cards (`read`, `bash`, `edit`, `write`) use the `pi-ext` tidy host, so they look like every other Pi card. The neutral `agy` card has its own spec in `pi-ext` (`tidy/cards/specs/misc.ts`).

## Safety rules

- Replay ids start with `agy-replay-`. Bridged Pi tool calls keep agy's call ids. `pi-ext`'s broker treats both `cursor-replay-` and `agy-replay-` ids as replay.
- Built-in cards are used only when the tidy host announced it owns them and they are active. Otherwise every call replays as the neutral `agy` card. A `tool_call` guard blocks any `agy-replay-*` call that is not served by the host with a recorded result, so Pi can never run the real tool.
- Results are one-shot and fail closed. The `agy` card tool throws when no result is recorded.
- Calls through our own loopback MCP bridge (`mcpServer` `pi-bridge*`, or a `bridge_*` meta tool) are dropped from replay. They already have real Pi cards.
- Ephemeral helper turns (summaries, cache warming) never replay. When replay is not available, the old `agy-native-event` status entries are used.
- The `agy` tool is in Pi's active set only while an agy model is selected, and the bridge never exposes it to agy.

## Edge cases

- A bridge call that parks while a card is still running gives that card a placeholder result (no terminate hint). A turn that ends with a card unfinished gives it a placeholder with `terminate`, so Pi does not call back.
- A duplicate `tool_call` frame opens one card. An end frame under a different id is adopted only when exactly one card is open.
- Known limit: if agy finishes its whole turn in the few milliseconds Pi needs to render the cards, the continuation finds no live turn. agy needs another model inference after a tool result, so this has not been seen.

## Verify

- `npm test -w @iurysza/pi-agy-acp` (`replay-map`, `replay-provider`, `replay-register`).
- Live: `packages/pi-agy-acp/scripts/live-replay-pi.sh` starts an isolated Pi with the tidy cards and this package. `AGY_LIVE_BRIDGE=none` makes agy use its own tools.
- Re-capture frames: `AGY_ACP_LIVE=1 npx tsx packages/pi-agy-acp/scripts/probe-native-frames.mjs out.jsonl`.
