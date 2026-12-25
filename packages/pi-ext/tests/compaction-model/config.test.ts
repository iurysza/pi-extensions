import assert from "node:assert/strict";
import test from "node:test";
import { parseModelReference, resolveConfig } from "../../extensions/compaction-model/config.js";

const quiet = () => {};

test("no compactionModel keeps Pi's default compaction", () => {
  assert.equal(resolveConfig({}, undefined, quiet), null);
});

test("a global model routes every reason", () => {
  assert.deepEqual(resolveConfig({ compactionModel: { model: "claude-code/claude-haiku-5-5" } }, undefined, quiet), {
    models: [{ model: "claude-code/claude-haiku-5-5" }], reasons: ["manual", "threshold", "overflow"], summaryMaxTokens: 24000, attemptTimeoutSeconds: 90,
  });
});

test("project settings can override or switch it off", () => {
  const global = { compactionModel: { model: "claude-code/claude-haiku-5-5" } };
  assert.equal(resolveConfig(global, { compactionModel: false }, quiet), null);
  assert.equal(resolveConfig(global, { compactionModel: { model: "cursor/claude-haiku-5-5@300k" } }, quiet)?.models[0].model, "cursor/claude-haiku-5-5@300k");
  assert.equal(resolveConfig({ compactionModel: { model: "a/b", enabled: false } }, undefined, quiet), null);
});

test("bad values warn and fall back", () => {
  const warnings: string[] = [];
  const config = resolveConfig({ compactionModel: { model: "a/b", thinkingLevel: "huge", reasons: ["nope"] } }, undefined, (m) => warnings.push(m));
  assert.equal(config?.models[0].thinking, undefined);
  assert.deepEqual(config?.reasons, ["manual", "threshold", "overflow"]);
  assert.equal(warnings.length, 2);
});

test("model references split on the first slash only", () => {
  assert.deepEqual(parseModelReference("cursor/claude-haiku-5-5@300k"), { provider: "cursor", modelId: "claude-haiku-5-5@300k" });
  assert.deepEqual(parseModelReference("openrouter/anthropic/claude"), { provider: "openrouter", modelId: "anthropic/claude" });
  assert.equal(parseModelReference("no-slash"), null);
  assert.equal(parseModelReference("/x"), null);
});

const parse = (compactionModel: unknown, project?: unknown) => {
  const warnings: string[] = [];
  const config = resolveConfig({ compactionModel }, project === undefined ? undefined : { compactionModel: project }, (m) => warnings.push(m));
  return { config, warnings };
};

test("the full settings contract parses without warnings", () => {
  const settings = {
    models: [{ model: "claude-code/claude-haiku-5-5", thinking: "low" }, { model: "agy/gemini-helium" }],
    backgroundThresholdPercent: 55, hardThresholdPercent: 70, attemptTimeoutSeconds: 90,
    promptFile: "~/.pi/agent/prompts/compaction.md", compactOnExitMinTokens: 100000,
  };
  const { config, warnings } = parse(settings);
  assert.deepEqual(config, { ...settings, reasons: ["manual", "threshold", "overflow"], summaryMaxTokens: 24000 });
  assert.deepEqual(warnings, []);
});

test("older names normalise to the new ones", () => {
  for (const key of ["thinking", "thinkingLevel"]) {
    const { config, warnings } = parse({ model: "a/b", [key]: "low", thresholdPercent: 70 });
    assert.deepEqual(config?.models, [{ model: "a/b", thinking: "low" }]);
    assert.equal(config?.hardThresholdPercent, 70);
    assert.deepEqual(warnings, []);
  }
});

test("a project's older name replaces the global new one", () => {
  const { config } = parse({ models: [{ model: "a/b" }], hardThresholdPercent: 70, prompt: "global" }, { model: "c/d", thresholdPercent: 80, promptFile: "p.md" });
  assert.deepEqual(config?.models, [{ model: "c/d" }]);
  assert.equal(config?.hardThresholdPercent, 80);
  assert.equal(config?.prompt, undefined);
  assert.equal(config?.promptFile, "p.md");
});

test("background preparation is off when unset, null or not below the hard threshold", () => {
  const models = [{ model: "a/b" }];
  assert.equal(parse({ models, hardThresholdPercent: 70 }).config?.backgroundThresholdPercent, undefined);
  assert.deepEqual(parse({ models, hardThresholdPercent: 70, backgroundThresholdPercent: null }).warnings, []);
  for (const background of [70, 80]) {
    const { config, warnings } = parse({ models, hardThresholdPercent: 70, backgroundThresholdPercent: background });
    assert.equal(config?.backgroundThresholdPercent, undefined);
    assert.equal(config?.hardThresholdPercent, 70);
    assert.match(warnings[0], /must be below hardThresholdPercent/);
  }
});

test("prompt with promptFile, bad list items and bad timeouts warn and fall back", () => {
  const both = parse({ model: "a/b", prompt: "x", promptFile: "y" });
  assert.equal(both.config?.prompt ?? both.config?.promptFile, undefined);
  assert.match(both.warnings[0], /Set only one of/);
  const items = parse({ models: [{ thinking: "low" }, { model: "a/b" }], attemptTimeoutSeconds: 0 });
  assert.deepEqual(items.config?.models, [{ model: "a/b" }]);
  assert.equal(items.config?.attemptTimeoutSeconds, 90);
  assert.equal(items.warnings.length, 2);
  assert.equal(parse({ models: [] }).config, null);
});
