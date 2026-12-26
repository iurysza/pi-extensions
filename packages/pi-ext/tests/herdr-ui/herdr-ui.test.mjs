import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import herdrUi from "../../extensions/herdr-ui/index.ts";

function load(terminal, reply = { code: 0, stdout: "<ui-data>\ninbox\n</ui-data>\n", stderr: "" }) {
  const was = process.env.HC_TERMINAL_ID, tools = [], runs = [];
  if (terminal) process.env.HC_TERMINAL_ID = terminal; else delete process.env.HC_TERMINAL_ID;
  // Only what the extension may touch: a prompt hook would throw here.
  try { herdrUi({ registerTool: (t) => tools.push(t), exec: async (...a) => { runs.push(a); return reply; } }); } finally {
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
