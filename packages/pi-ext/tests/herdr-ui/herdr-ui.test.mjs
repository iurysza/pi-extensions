import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { createShotBridge } from "@iurysza/herdr-ui/pi-shot-bridge";
import herdrUi from "../../extensions/herdr-ui/index.ts";

function load(terminal, reply = { code: 0, stdout: "<ui-data>\ninbox\n</ui-data>\n", stderr: "" }, bridge) {
  const was = process.env.HC_TERMINAL_ID, tools = [], runs = [], probes = [];
  if (terminal) process.env.HC_TERMINAL_ID = terminal; else delete process.env.HC_TERMINAL_ID;
  // Only what the extension may touch: a prompt hook would throw here.
  try { herdrUi({ registerTool: (t) => tools.push(t), exec: async (...a) => { const probe = a[1][0] === "--version"; (probe ? probes : runs).push(a); return typeof reply === "function" ? reply(...a) : probe ? { code: 1, stdout: "", stderr: "" } : reply; } }, bridge); } finally {
    if (was === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = was;
  }
  return { tool: tools[0], runs, probes };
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

const VERSION = { code: 0, stdout: '{"version":1,"ok":true,"value":{"engine":"blood","release":"9","contract":1}}\n', stderr: "" }, DONE = { code: 0, stdout: "done\n", stderr: "" };
const answers = (version, rest = DONE) => (_file, args) => args[0] === "--version" ? version : rest;
function forced(t, value) {
  const was = process.env.HERDR_CTL_BIN;
  process.env.HERDR_CTL_BIN = value;
  t.after(() => { if (was === undefined) delete process.env.HERDR_CTL_BIN; else process.env.HERDR_CTL_BIN = was; });
}

test("a native herdr-ctl on PATH is used, and asked for once", async () => {
  const { tool, runs, probes } = load("t1", answers(VERSION));
  await Promise.all([1, 2].map(() => tool.execute("1", { verb: "act", target: "@e1" })));
  assert.deepEqual(runs.map((r) => [r[0], r[1]]), [["herdr-ctl", ["--", "act", "@e1"]], ["herdr-ctl", ["--", "act", "@e1"]]]);
  assert.equal(probes.length, 1);
});

test("a missing program, another contract or another program leaves the JavaScript one", async () => {
  for (const version of [{ code: 1, stdout: "", stderr: "ENOENT" }, { ...VERSION, stdout: VERSION.stdout.replace('"contract":1', '"contract":2') }, { ...DONE }, { ...VERSION, code: 2 }]) {
    const { tool, runs } = load("t1", answers(version));
    await tool.execute("1", { verb: "here" });
    assert.equal(runs[0][0], process.execPath);
    assert.match(runs[0][1][0], /herdr-ctl\.mjs$/);
  }
});

test("an act that failed is never tried on the other version", async () => {
  const { tool, runs } = load("t1", answers(VERSION, { code: 1, stdout: "", stderr: "spawn herdr-ctl ENOENT" }));
  await assert.rejects(tool.execute("1", { verb: "act", target: "@e1" }), /ENOENT/);
  assert.equal(runs.length, 1);
});

test("HERDR_CTL_BIN decides, and a bad one is an error", async (t) => {
  forced(t, "/x/herdr-ctl");
  const good = load("t1", answers(VERSION));
  await good.tool.execute("1", { verb: "here" });
  assert.equal(good.runs[0][0], "/x/herdr-ctl");
  const bad = load("t1", answers({ code: 1, stdout: "", stderr: "ENOENT" }));
  await assert.rejects(bad.tool.execute("1", { verb: "here" }), /HERDR_CTL_BIN.*\/x\/herdr-ctl/);
  assert.equal(bad.runs.length, 0);
  process.env.HERDR_CTL_BIN = createRequire(import.meta.url).resolve("@iurysza/herdr-ui/herdr-ctl");
  const js = load("t1", answers(VERSION));
  await js.tool.execute("1", { verb: "here" });
  assert.deepEqual([js.runs[0][0], js.runs[0][1][0], js.probes.length], [process.execPath, process.env.HERDR_CTL_BIN, 0]);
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

function native(t, value = {}) {
  const { path } = shooter(t), asked = [];
  const shot = { path, width: 32, height: 16, bytes: 23, region: "panel", moved: false, unchanged: false, ms: 5, hash: "h1", ...value };
  const reply = (_file, args) => {
    if (args[0] === "--version") return VERSION;
    asked.push(args);
    if (args.includes("--with-snap") && args[1] === "work") return { code: 1, stdout: '{"version":1,"ok":false,"error":{"code":"unsupported","message":"no snapshot"}}', stderr: "" };
    return { code: 0, stdout: JSON.stringify({ version: 1, ok: true, value: { ...shot, ...(args.includes("--with-snap") ? { snap: {}, snapText: "inbox </ui-data>" } : {}) } }), stderr: "" };
  };
  return { ...load("t1", reply), asked, path };
}

test("a native herdr-ctl takes the shots, and is told only what this session has seen", async (t) => {
  const { tool, asked } = native(t), ctx = session(["image"]), go = (more) => tool.execute("1", { verb: "shot", region: "panel", ...more }, undefined, undefined, ctx);
  assert.deepEqual(types(await go({ ifChanged: true, demoProfile: true })), ["text", "image"]);
  await go({ ifChanged: true });
  await go({ withSnap: true });
  assert.deepEqual(asked, [["shot", "panel", "--json", "--bridge", "none"], ["shot", "panel", "--json", "--bridge", "h1"], ["shot", "panel", "--json", "--bridge", "none", "--with-snap"]]);
  await assert.rejects(tool.execute("1", { verb: "shot", region: "--allow-dev-capture" }, undefined, undefined, ctx), /invalid_request/);
  assert.equal(asked.length, 3);
});

test("a text-only model gets a native snapshot if there is one, and an asked-for one must be had", async (t) => {
  const { tool, asked } = native(t), go = (region, more, input = ["text"]) => tool.execute("1", { verb: "shot", region, ...more }, undefined, undefined, session(input));
  const r = await go("panel");
  assert.equal(r.content[0].text.match(/<\/ui-data>/g).length, 1, "screen text cannot close its frame");
  assert.ok(!(await go("work")).content[0].text.includes("<ui-data>"));
  assert.equal(asked.length, 3);
  await assert.rejects(go("work", { withSnap: true }, ["image"]), /unsupported: no snapshot/);
});
