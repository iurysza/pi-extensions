# Changelog

## Unreleased

- `skipPermissions` now defaults to false: agy permission requests open a Pi dialog when interactive and are rejected at once when headless. `/agy permissions on` and `AGY_SKIP_PERMISSIONS=1` opt in to auto-approve. UI text no longer says prompts hang.
- Stability: `request_permission` fails closed at once when Pi has no UI; permission dialogs close when their request ends; `session/cancel` is sent once per turn; the abort listener is removed when a turn settles.
- No orphans: an exit hook kills every live agy process group, and a pid registry (`acp-pids/`) lets the next Pi start kill a server whose Pi was SIGKILLed. See `docs/PROCESS-LIFECYCLE.md`.
- Removed the leftover stream-json staging from `src/acp/home.ts`.
- Native tool replay: agy's own read, edit, write and shell calls show as real Pi cards (`read`, `edit` with an inline diff, `write`, `bash`), and web search, todos and MCP calls as a neutral `agy` card. Display only: nothing is re-run. See `ai-artifacts/specs/2026-12-01-agy-native-tool-replay.md`.
- Replay continuation: a turn that settles before Pi calls back (a slow permission dialog or hook) is still re-attached, and its reply is read instead of being replaced by a resume prompt.
- Replay cards: finished cards no longer wait for a long background command (3 s hold bound, then "still running" and a follow-up card with the real result). Open cards at a bridge park work the same way. Every card of the last message sets `terminate` at turn end. Replay is also flushed after a redelivery turn, and the `pi.events` listeners are disposed on session shutdown.
- Replay after an abort: the next prompt no longer ends as "Operation aborted" when the previous turn parked a native card and was aborted. Replay ids and the retained handle are dropped on abort and on `agent_end`, and only results after the last assistant message count.
- Replay and compaction: a turn that settles before a mid-turn compaction is still read to the end. Failed cards keep `terminate`. Gate-owned `bash`/`write`/`edit` replay as neutral cards. The hold bound no longer splits a sentence, and continuation messages drop leading blank lines.
- Fixed a crash in the prebundled build on the first native tool completion (helper functions declared inside a `switch` case were never initialised).

## 0.1.0

First release of the fork. Derived from `@estebanforge/pi-antigravity-bridge` 1.17.2 (see NOTICE; the upstream changelog lives in that repository).

- Pi provider id `agy`, model names like `Gemini 4 Neon (agy)`.
- ACP engine only (`agy acp`). Removed: stream-json engine, engine picker, `AskAntigravity` tool, web tools, patch cleanup, staged carrier agent.
- Vendored the small used parts of `pi-tui-dialogs` and inlined one banner string from `pi-ask-shared`, so neither is a dependency.
- Pi packages are peer dependencies. `@modelcontextprotocol/sdk` pinned to 1.32.2.
- Startup prebundle loader (`src/index.ts` loads `src/main.ts`).
