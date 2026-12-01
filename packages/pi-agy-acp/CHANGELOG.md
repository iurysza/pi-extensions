# Changelog

## Unreleased

- Native tool replay: agy's own read, edit, write and shell calls show as real Pi cards (`read`, `edit` with an inline diff, `write`, `bash`), and web search, todos and MCP calls as a neutral `agy` card. Display only: nothing is re-run. See `ai-artifacts/specs/2026-12-01-agy-native-tool-replay.md`.
- Fixed a crash in the prebundled build on the first native tool completion (helper functions declared inside a `switch` case were never initialised).

## 0.1.0

First release of the fork. Derived from `@estebanforge/pi-antigravity-bridge` 1.17.2 (see NOTICE; the upstream changelog lives in that repository).

- Pi provider id `agy`, model names like `Gemini 4 Neon (agy)`.
- ACP engine only (`agy acp`). Removed: stream-json engine, engine picker, `AskAntigravity` tool, web tools, patch cleanup, staged carrier agent.
- Vendored the small used parts of `pi-tui-dialogs` and inlined one banner string from `pi-ask-shared`, so neither is a dependency.
- Pi packages are peer dependencies. `@modelcontextprotocol/sdk` pinned to 1.32.2.
- Startup prebundle loader (`src/index.ts` loads `src/main.ts`).
