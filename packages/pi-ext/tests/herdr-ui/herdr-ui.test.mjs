import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createShotBridge } from "@iurysza/herdr-ui/pi-shot-bridge";
import herdrUi from "../../extensions/herdr-ui/index.ts";

function load(terminal, reply = { code: 0, stdout: "<ui-data>\ninbox\n</ui-data>\n", stderr: "" }, bridge) {
  const was = process.env.HC_TERMINAL_ID, tools = [], runs = [];
  if (terminal) process.env.HC_TERMINAL_ID = terminal; else delete process.env.HC_TERMINAL_ID;
  // Only what the extension may touch: a prompt hook would throw here.
  try { herdrUi({ registerTool: (t) => tools.push(t), exec: async (...a) => { runs.push(a); return reply; } }, bridge); } finally {
    if (was === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = was;
  }
  return { tool: tools[0], runs };
}

test("herdr_ui is only there in a Herdr terminal, and adds nothing to the prompt", () => {
  assert.equal(load(null).tool, undefined);
  const { tool } = load("t1");
  assert.equal(tool.exposure, "deferred");
  assert.equal(tool.promptSnippet, undefined);
  assert.equal(tool.promptGuidelines, undefined);
});

test("herdr_ui passes its arguments as arguments, never as flags or a shell line", async () => {
  const { tool, runs } = load("t1");
  const out = await tool.execute("1", { verb: "fill", target: "@e1", value: "--json; rm x" });
  const [bin, [cli, ...args]] = runs[0];
  assert.equal(bin, process.execPath);
  assert.ok(existsSync(cli));
  assert.deepEqual(args, ["--", "fill", "@e1", "--json; rm x"]);
  assert.match(out.content[0].text, /^<ui-data>/);
});

test("a refusal is a failed call with its remedy", async () => {
  const { tool } = load("t1", { code: 1, stdout: "error stale_ref: gone\nremedy: herdr-ctl snap inbox\n", stderr: "" });
  await assert.rejects(tool.execute("1", { verb: "act", target: "@e1" }), /stale_ref.*\n.*snap inbox/);
});

const session = (input) => ({ model: { input }, sessionManager: { getSessionId: () => "s", getEntries: () => [] } });
function shooter(t) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-ui-shot-")), path = join(dir, "a.jpg"), asked = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, Buffer.from("ffd8ffc00011080010002003012200021101031101ffd9", "hex"));
  const capture = async (o) => { asked.push(o); return { ok: true, value: { path, width: 32, height: 16, bytes: 23, region: o.region, moved: false, unchanged: false, ms: 5, hash: "h", ...(o.withSnap ? { snap: await o.snapFn(o.region) } : {}) } }; };
  const loaded = load("t1", undefined, async () => createShotBridge({ capture, snapFn: async () => ({ label: "Leads only" }) }));
  return { ...loaded, asked, path };
}
const types = (r) => r.content.map((c) => c.type);

test("only an explicit shot carries an image; snap never does", async (t) => {
  const { tool, asked, runs } = shooter(t), ctx = session(["text", "image"]);
  assert.deepEqual(types(await tool.execute("1", { verb: "snap", target: "inbox", withSnap: true, region: "panel" }, undefined, undefined, ctx)), ["text"]);
  assert.equal(asked.length, 0);
  const r = await tool.execute("2", { verb: "shot", region: "panel" }, undefined, undefined, ctx);
  assert.deepEqual(types(r), ["text", "image"]);
  assert.equal(r.content[1].mimeType, "image/jpeg");
  assert.equal(runs.length, 1, "a shot doesn't go through the CLI");
  await assert.rejects(tool.execute("3", { verb: "shot" }, undefined, undefined, ctx), /invalid_request/);
});

test("a text-only model gets the path and the snapshot", async (t) => {
  const { tool, path } = shooter(t), r = await tool.execute("1", { verb: "shot", region: "panel" }, undefined, undefined, session(["text"]));
  assert.deepEqual(types(r), ["text"]);
  assert.ok(r.content[0].text.includes(path)); assert.match(r.content[0].text, /<ui-data>[^]*Leads only/);
});

test("the seventh shot of a session is refused", async (t) => {
  const { tool, asked } = shooter(t), ctx = session(["image"]), go = () => tool.execute("1", { verb: "shot", region: "panel" }, undefined, undefined, ctx);
  for (let i = 0; i < 6; i++) await go();
  await assert.rejects(go(), /shot_limit/);
  assert.equal(asked.length, 6);
});

test("the real bridge loads and refuses the live window, whatever the model passes", async (t) => {
  const { tool } = load("t1"), was = { home: process.env.HERDR_APP_HOME, bin: process.env.HERDR_APP_BIN };
  // Even a broken guard couldn't reach the app: there is none at this path.
  delete process.env.HERDR_APP_HOME; process.env.HERDR_APP_BIN = "/nonexistent/herdr-app";
  t.after(() => { for (const [k, v] of [["HERDR_APP_HOME", was.home], ["HERDR_APP_BIN", was.bin]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  await assert.rejects(tool.execute("1", { verb: "shot", region: "panel", demoProfile: true }, undefined, undefined, session(["image"])), /live Herdr window/);
});
