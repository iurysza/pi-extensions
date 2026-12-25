import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspectConfig, loadConfig, readOverrides, resetOverrides, resolveLayeredConfig, updateOverrides, writeOverrides } from "../../extensions/compaction-model/config.js";

const profile = {
  models: [{ model: "a/b", thinking: "low" }], backgroundThresholdPercent: 55, hardThresholdPercent: 70,
  compactOnExitMinTokens: 100_000, promptFile: "p.md",
};
const layered = (overrides: object | undefined, project?: unknown, global: unknown = profile) => {
  const warnings: string[] = [];
  const config = resolveLayeredConfig({ compactionModel: global }, overrides as any, project === undefined ? undefined : { compactionModel: project }, (m) => warnings.push(m));
  return { config, warnings };
};

function agentDir(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "compaction-overrides-"));
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, path: process.env.PI_COMPACTION_MODEL_CONFIG };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  delete process.env.PI_COMPACTION_MODEL_CONFIG;
  mkdirSync(join(root, "agent"));
  mkdirSync(join(root, "project", ".pi"), { recursive: true });
  t.after(() => {
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.path !== undefined) process.env.PI_COMPACTION_MODEL_CONFIG = saved.path;
    rmSync(root, { recursive: true, force: true });
  });
  const write = (path: string, value: unknown) => writeFileSync(join(root, path), JSON.stringify(value));
  const ctx = (trusted: boolean) => ({ cwd: join(root, "project"), isProjectTrusted: () => trusted, model: undefined });
  return { root, write, ctx, file: join(root, "agent", "pi-compaction-model.json") };
}

test("overrides sit between the profile and the project", () => {
  assert.equal(layered({ hardThresholdPercent: 80 }).config?.hardThresholdPercent, 80);
  assert.equal(layered({ hardThresholdPercent: 80 }, { hardThresholdPercent: 90 }).config?.hardThresholdPercent, 90);
  assert.deepEqual(layered({ models: [{ model: "c/d" }] }).config?.models, [{ model: "c/d" }]);
  assert.equal(layered({ hardThresholdPercent: 80 }, false).config, null);
});

test("null turns off optional profile defaults without a warning", () => {
  const { config, warnings } = layered({ backgroundThresholdPercent: null, hardThresholdPercent: null, compactOnExitMinTokens: null, prompt: null });
  assert.deepEqual(config, { models: profile.models, reasons: ["manual", "threshold", "overflow"], attemptTimeoutSeconds: 90, summaryMaxTokens: 24000 });
  assert.deepEqual(warnings, []);
});

test("enabled turns the custom model off, or on again over a profile that says false", () => {
  assert.equal(layered({ enabled: false }).config, null);
  assert.equal(layered({ hardThresholdPercent: 80 }, undefined, false).config, null);
  assert.equal(layered({ enabled: true, models: [{ model: "c/d" }] }, undefined, false).config?.models[0].model, "c/d");
  assert.deepEqual(layered({ models: [{ model: "c/d" }] }, undefined, undefined).config?.models, [{ model: "c/d" }]);
});

test("updates are atomic, keep other fields and replace a whole key group", (t) => {
  const { root, file } = agentDir(t);
  updateOverrides({ promptFile: "x.md", hardThresholdPercent: 75 });
  updateOverrides({ prompt: "inline" });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { hardThresholdPercent: 75, prompt: "inline" });
  assert.deepEqual(readdirSync(join(root, "agent")), ["pi-compaction-model.json"]);
  resetOverrides();
  assert.equal(existsSync(file), false);
  resetOverrides();
  assert.deepEqual(readOverrides(), {});
});

test("the path can come from an argument or the environment", (t) => {
  const { root } = agentDir(t);
  const path = join(root, "deep", "custom.json");
  writeOverrides({ enabled: false }, path);
  assert.deepEqual(readOverrides(), {});
  process.env.PI_COMPACTION_MODEL_CONFIG = path;
  try { assert.deepEqual(readOverrides(), { enabled: false }); } finally { delete process.env.PI_COMPACTION_MODEL_CONFIG; }
});

test("a broken override file warns and leaves the profile in charge", (t) => {
  const { write, ctx, file } = agentDir(t);
  write("agent/settings.json", { compactionModel: profile });
  for (const text of ["{ nope", "[1]"]) {
    writeFileSync(file, text);
    const warnings: string[] = [];
    assert.equal(loadConfig(ctx(false), (m) => warnings.push(m))?.config.hardThresholdPercent, 70);
    assert.equal(warnings.length, 1);
  }
});

test("loading and inspecting use all three files, and the project only when trusted", (t) => {
  const { write, ctx } = agentDir(t);
  write("agent/settings.json", { compactionModel: profile });
  write("project/.pi/settings.json", { compactionModel: { hardThresholdPercent: 90 } });
  updateOverrides({ hardThresholdPercent: 80 });
  assert.equal(loadConfig(ctx(false))?.config.hardThresholdPercent, 80);
  assert.equal(loadConfig(ctx(true))?.config.hardThresholdPercent, 90);
  const trusted = inspectConfig(ctx(true));
  assert.equal(trusted.effective?.hardThresholdPercent, 90);
  assert.equal(trusted.profileDefaults?.hardThresholdPercent, 70);
  assert.deepEqual(trusted.userOverrides, { hardThresholdPercent: 80 });
  assert.equal(trusted.hasProjectOverride, true);
  assert.equal(trusted.editable.hardThresholdPercent, 80);
  assert.equal(inspectConfig(ctx(false)).hasProjectOverride, false);
  updateOverrides({ enabled: false });
  const off = inspectConfig(ctx(false));
  assert.equal(off.effective, null);
  assert.equal(off.editable.enabled, false);
  assert.deepEqual(off.editable.models, profile.models);
});
