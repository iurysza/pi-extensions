# @iurysza/pi-agy-acp

Use Google Antigravity models (Gemini and Claude through your `agy` subscription) inside [Pi](https://pi.dev).

Pi registers an `agy` provider. Pick `Gemini 4 Neon (agy)` or `Claude Opus 5.5 (agy)` in `/model` and each turn runs through the official, unmodified `agy acp` server. agy keeps its own agent loop. Pi's other tools reach agy through a loopback MCP bridge, and those calls come back as real Pi tool calls.

This is a scoped fork of [`@estebanforge/pi-antigravity-bridge`](https://github.com/EstebanForge/pi-extensions) v1.17.2 by EstebanForge (MIT). See [NOTICE](NOTICE). It keeps only the ACP engine. The stream-json engine, the engine picker and the `AskAntigravity` tool are gone.

## What you get

- Streaming text and thinking, with token usage from the server.
- Multi-turn sessions through `session/load`, with history sync and a context digest after model switches or compaction.
- A loopback HTTP MCP bridge. Pi tools appear to agy as MCP tools. A call parks the turn, runs as a real Pi `toolUse`, and the result goes back through `bridge_poll_result`.
- Permission routing: agy `request_permission` frames and an optional approval gate in front of agy's mutating native tools.
- `/agy` command for doctor, settings, mode, readonly, tools, tasks, artifacts, quota and more.

## Install

```bash
pi install npm:@iurysza/pi-agy-acp
```

You need the `agy` CLI (1.5.21 or newer works today), already signed in. Run `agy` once in a terminal to sign in. The extension never signs in for you. It finds `agy` on `PATH`, or through `AGY_BIN`.

## Use

1. Start Pi and run `/model`.
2. Pick a model with `(agy)` in its name.
3. Send a message.

`/agy doctor` shows health, the config file and the log directory.

## Config

Config lives in `<agentDir>/pi-agy-acp/config.json` (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`). Daily debug logs are under `<agentDir>/../extensions-data/iurysza/pi-agy-acp/logs`. Set `AGY_DEBUG=1` for the full trail.

Common environment overrides: `AGY_BIN`, `AGY_BRIDGE_TOOLS`, `AGY_DIGEST`, `AGY_SYSTEM_PROMPT`, `AGY_TURN_TIMEOUT_MIN`, `AGY_INACTIVITY_TIMEOUT_MIN`, `AGY_APPROVALS`, `AGY_APPROVALS_MODE`, `AGY_READONLY`, `AGY_SKIP_PERMISSIONS`, `AGY_USAGE_ESTIMATE`, `AGY_ACP_SESSION_TIMEOUT_MS`, `AGY_ACP_SESSION_RETRY`.

## Limits

- agy runs its own native tools (`run_command`, `write_file`, `edit_file`, and so on). Their edits land on disk directly, so Pi's inline diff review does not engage. The [approval gate](docs/APPROVAL-GATE.md) can put review in front of them.
- Plan mode is refused on provider turns: the CLI does not gate writes under plan ([antigravity-cli#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181)).
- Cost stays zero. agy bills your subscription quota.

## Docs

- [ACP protocol reference](docs/ACP-PROTOCOL-REFERENCE.md), as observed live against `agy acp`.
- [Approval gate](docs/APPROVAL-GATE.md).
- Design notes for this fork: `ai-artifacts/` in the repository root.

## Terms of service

This extension wraps the official `agy` binary and never modifies it. Check Google's Antigravity terms for your use.

## Credit

Forked from [EstebanForge/pi-extensions](https://github.com/EstebanForge/pi-extensions) (`packages/pi-antigravity-bridge`), MIT. The original LICENSE is kept as is.
