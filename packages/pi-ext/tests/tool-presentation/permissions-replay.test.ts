import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { replayProviderLabel } from "../../extensions/tool-presentation/cursor-replay-broker.js";

// The permissions extension reads ~/.pi/agent/permissions.json when its module
// loads: point HOME at a scratch dir first so the test never touches real settings.
async function loadReadOnlyPermissions() {
  const home = mkdtempSync(join(tmpdir(), "perm-replay-"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "permissions.json"), JSON.stringify({ mode: "read-only" }));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const mod = await import("../../extensions/permissions/main.js");
    const handlers: Record<string, (event: any, ctx: any) => Promise<unknown>> = {};
    const pi = {
      events: { emit() {}, on: () => () => {} },
      registerCommand() {},
      on: (name: string, handler: any) => {
        handlers[name] = handler;
      },
    };
    mod.default(pi as never);
    return { call: handlers.tool_call!, cleanup: () => rmSync(home, { recursive: true, force: true }) };
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

describe("permissions extension and replay cards", () => {
  it("never judges display-only replay cards, from either provider", async () => {
    const { call, cleanup } = await loadReadOnlyPermissions();
    try {
      const ctx = { cwd: "/work", hasUI: true, ui: { confirm: async () => assert.fail("a replay card must not open a dialog") } };
      for (const toolCallId of ["agy-replay-7", "cursor-replay-3"]) {
        assert.equal(await call({ toolCallId, toolName: "edit", input: { path: "/work/a.ts" } }, ctx), undefined, toolCallId);
        assert.equal(await call({ toolCallId, toolName: "bash", input: { command: "git push origin main" } }, ctx), undefined, toolCallId);
      }
    } finally {
      cleanup();
    }
  });

  it("still blocks the same calls when they are real", async () => {
    const { call, cleanup } = await loadReadOnlyPermissions();
    try {
      const ctx = { cwd: "/work", hasUI: true, ui: { confirm: async () => false } };
      const edit = (await call({ toolCallId: "toolu_1", toolName: "edit", input: { path: "/work/a.ts" } }, ctx)) as { block?: boolean };
      assert.equal(edit?.block, true);
    } finally {
      cleanup();
    }
  });

  it("names the provider in replay error text from the id prefix", () => {
    assert.equal(replayProviderLabel("agy-replay-1"), "agy");
    assert.equal(replayProviderLabel("cursor-replay-1"), "Cursor");
  });
});
