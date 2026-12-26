# Background compaction

Code: `packages/pi-ext/extensions/compaction-model/`. The extension writes Pi's compaction summary with a configured model, and can write it before Pi needs it.

## Flow

1. At `turn_end`, when context use reaches `backgroundThresholdPercent`, it copies the branch position and starts a summary. The agent keeps working.
2. When Pi compacts, `session_before_compact` returns the prepared summary with its own cut point. Turns added after the copy stay word for word.
3. If the job is still running, the hook waits for it. If no usable summary exists, it writes one then. If every model fails, Pi's session model takes over.

`background.ts` holds the states: `idle -> preparing -> ready -> idle`, or `preparing -> cooldown` after every model fails. Cooldown ends when the context has grown by 5% of the window.

## When a prepared summary is dropped

- The copied tip is no longer on the branch.
- Another compaction happened.
- A summarised turn was edited later with a `context_edit`.
- The summary plus the kept turns would reach the hard threshold.
- `/compact` has instructions.
- The session ends or reloads.
- The settings change in the UI.

Escape stops the agent or the wait, not the job. Each drop writes a `compaction-model-unused` session entry with the reason.

## Settings

```jsonc
"compactionModel": {
  "models": [{ "model": "claude-code/claude-haiku-5-5", "thinking": "low" }],
  "backgroundThresholdPercent": 55,  // omit or null: no background work
  "hardThresholdPercent": 70,
  "attemptTimeoutSeconds": 90,       // per model
  "promptPreset": "factory-anchored", // or "prompt" or "promptFile"; only one
  "compactOnExitMinTokens": 100000
}
```

`/compact-model settings` saves changes to `pi-compaction-model.json` in Pi's agent folder, with the same fields. Order: `settings.json`, then that file, then a trusted project's `.pi/settings.json`. The last one wins. A `null` turns off an optional value from an earlier layer. `PI_COMPACTION_MODEL_CONFIG` changes the path.

After each change the UI emits `compaction-model:settings-changed`, which drops the background summary.

`/compact-model prepare` starts the summary at any context size.

### Summary prompt

Set one of `prompt` (text), `promptFile` (path) or `promptPreset` (ID). A later layer that sets any of them replaces the earlier choice, and `null` goes back to Pi's prompt. Two of them in one layer, or an unknown ID, warn and use Pi's prompt.

`presets.json` holds the presets: `factory-anchored`, `claude-9-section`, `codex-handoff`, `debug-forensics`, `lead-orchestration` and `lean-fast`. Herdr Pilot offers the same IDs and labels, so change both together. A preset holds only the summary structure. `summarize.ts` adds the tool ban and the rule for the previous summary.

In the settings UI, `Edit custom prompt…` opens with the active preset's text. Saving stores it as `prompt`, so later preset changes do not reach it.

The older `model`, `thinkingLevel` and `thresholdPercent` still work.

`hardThresholdPercent` acts when the agent is idle. Mid-run compaction follows Pi's own `compaction.reserveTokens`, so set that to 30% of the window for a mid-run limit of 70%. Pi runs its own check after `agent_end`, so the idle check looks at the context size again just before it compacts. It does nothing when Pi has already compacted and no reply has arrived since.

## Things to know

- `prepare.ts` copies a private function from Pi 1.10. `prepare.test.ts` compares it with the installed original, so a Pi upgrade that changes it fails the test.
- `pi-agy-acp` adds file activity to `event.preparation`. The hook merges those lists into the prepared summary.
- Without a custom prompt or preset the summary uses Pi's `compact()`. With one, `summarize.ts` makes a single call. The first user message, file lists and session pointer are added in code either way.
- The summary call uses the session ID `<id>:compact`, and follow-up suggestions use `<id>:follow-up`, so a provider never mixes them with the main conversation.
