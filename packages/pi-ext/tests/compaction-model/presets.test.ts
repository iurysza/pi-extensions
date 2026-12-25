import assert from "node:assert/strict";
import test from "node:test";
import { resolveConfig, resolveLayeredConfig } from "../../extensions/compaction-model/config.js";
import { COMPACTION_PROMPT_PRESETS, findPromptPreset } from "../../extensions/compaction-model/presets.js";
import { loadPrompt } from "../../extensions/compaction-model/summarize.js";

const layered = (global: object, overrides?: object, project?: object) => {
  const warnings: string[] = [];
  const config = resolveLayeredConfig({ compactionModel: { model: "a/b", ...global } }, overrides as any, project && { compactionModel: project }, (m) => warnings.push(m));
  const { prompt, promptFile, promptPreset } = config!;
  return { chosen: JSON.parse(JSON.stringify({ prompt, promptFile, promptPreset })), warnings };
};

test("the six presets are complete and unique", () => {
  // Herdr Pilot offers the same IDs and labels.
  assert.deepEqual(COMPACTION_PROMPT_PRESETS.map(({ id, label }) => [id, label]), [
    ["factory-anchored", "Factory anchored"], ["claude-9-section", "Claude 9-section"], ["codex-handoff", "Codex handoff"],
    ["debug-forensics", "Debug & forensics"], ["lead-orchestration", "Lead & multi-agent"], ["lean-fast", "Lean & compact"],
  ]);
  for (const key of ["id", "label", "description", "prompt"] as const) {
    const values = COMPACTION_PROMPT_PRESETS.map((preset) => preset[key]);
    assert.ok(values.every((value) => value.trim()), key);
    assert.equal(new Set(values).size, 6, key);
  }
  assert.equal(findPromptPreset("lean-fast")?.label, "Lean & compact");
  for (const id of ["nope", undefined, null]) assert.equal(findPromptPreset(id), undefined);
});

test("each preset keeps its section headings in order", () => {
  const headings = (id: string) => findPromptPreset(id)!.prompt.split("\n").filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
  assert.deepEqual(headings("factory-anchored"), ["Session Intent", "Decisions & Rationale", "File & Code State", "Verification & Errors", "Next Steps"]);
  assert.deepEqual(headings("claude-9-section"), ["1. Primary Request and Intent", "2. Key Technical Concepts", "3. Files and Code Sections", "4. Errors and Fixes",
    "5. Problem Solving", "6. All User Messages", "7. Pending Tasks", "8. Current Work", "9. Next Step"]);
  assert.deepEqual(headings("codex-handoff"), ["Goal & Constraints", "Progress", "Key Decisions", "Next Steps", "Critical References"]);
  assert.deepEqual(headings("debug-forensics"), ["Symptom & Repro", "Exact Errors & Logs", "Hypotheses Tested", "Confirmed Findings", "Changes Tried", "Next Diagnostic Step"]);
  assert.deepEqual(headings("lead-orchestration"), ["Active Goal & Scope", "Workers, Branches & Commits", "User Decisions & Standing Constraints", "Open Threads & Cards",
    "Verified vs Unverified", "Immediate Next Actions"]);
  assert.deepEqual(headings("lean-fast"), ["Active Task", "Decisions & Constraints", "State", "Next"]);
});

test("a preset resolves, and the last layer that sets any prompt key wins", () => {
  assert.deepEqual(layered({ promptPreset: "lean-fast" }), { chosen: { promptPreset: "lean-fast" }, warnings: [] });
  assert.deepEqual(layered({ promptFile: "p.md" }, { promptPreset: "lean-fast" }), { chosen: { promptPreset: "lean-fast" }, warnings: [] });
  assert.deepEqual(layered({ promptPreset: "lean-fast" }, { prompt: "mine" }), { chosen: { prompt: "mine" }, warnings: [] });
  assert.deepEqual(layered({ prompt: "x" }, { promptPreset: "lean-fast" }, { promptFile: "p.md" }), { chosen: { promptFile: "p.md" }, warnings: [] });
});

test("a null preset clears earlier prompts without a warning", () => {
  for (const global of [{ promptPreset: "lean-fast" }, { promptFile: "p.md" }]) {
    assert.deepEqual(layered(global, { promptPreset: null }), { chosen: {}, warnings: [] });
    assert.deepEqual(layered(global, { prompt: null, promptFile: null, promptPreset: null }), { chosen: {}, warnings: [] });
  }
});

test("two prompt keys in one layer, or an unknown preset, warn and use Pi's prompt", () => {
  for (const other of [{ prompt: "x" }, { promptFile: "y" }, { prompt: "x", promptFile: "y" }]) {
    const { chosen, warnings } = layered({ promptPreset: "lean-fast", ...other });
    assert.deepEqual(chosen, {});
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /only one of prompt, promptFile and promptPreset/);
  }
  const unknown = layered({ promptPreset: "nope" });
  assert.deepEqual(unknown.chosen, {});
  assert.match(unknown.warnings.join(), /Unknown promptPreset 'nope'/);
  const config = resolveConfig({ compactionModel: { model: "a/b", promptPreset: 7 } }, undefined, () => {});
  assert.equal(config?.promptPreset, undefined);
});

test("loadPrompt returns the preset's text, and warns about an unknown one", () => {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.equal(loadPrompt({ promptPreset: "codex-handoff" }, warn), findPromptPreset("codex-handoff")!.prompt);
  assert.equal(loadPrompt({ prompt: "mine", promptPreset: "codex-handoff" }, warn), "mine");
  assert.equal(loadPrompt({}, warn), undefined);
  assert.deepEqual(warnings, []);
  assert.equal(loadPrompt({ promptPreset: "nope" }, warn), undefined);
  assert.match(warnings.join(), /Unknown promptPreset 'nope'/);
});
