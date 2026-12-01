# @iurysza/pi-agy-acp

Pi provider over the unmodified `agy acp` server. Fork of `@estebanforge/pi-antigravity-bridge` 1.17.2, ACP engine only.

- Entry: `src/index.ts` is the prebundle loader, `src/main.ts` is the extension. Never put logic in the loader.
- ACP driver: `src/acp/`. Turn orchestration: `src/provider.ts`. MCP tool bridge: `src/mcp-server.ts`, `src/bridge-catalog.ts`.
- Native tool cards: `src/replay/` (spec `ai-artifacts/specs/2026-12-01-agy-native-tool-replay.md`). Display only; replay ids start with `agy-replay-`. Fixtures in `tests/fixtures/native-frames/`.
- Never patch or modify `agy`. Never answer agy auth, trust or permission dialogs on the user's behalf in tests.
- Closed loop from the repo root: `npm run check`. Package only: `npm run typecheck -w @iurysza/pi-agy-acp`, `npm test -w @iurysza/pi-agy-acp`.
- Keep `LICENSE` (upstream MIT) and `NOTICE`.
