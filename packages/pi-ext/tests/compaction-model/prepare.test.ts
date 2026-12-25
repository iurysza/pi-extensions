// prepare.ts copies a private Pi function. This compares it with the original.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { prepareBranch } from "../../extensions/compaction-model/prepare.js";

let root = dirname(fileURLToPath(import.meta.url));
while (!existsSync(join(root, "node_modules/@earendil-works/pi-coding-agent"))) root = dirname(root);
const original = await import(pathToFileURL(join(root, "node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js")).href);

const user = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as any;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content: any[], stopReason = "stop") => ({ role: "assistant", content, api: "x", provider: "x", model: "x", usage, stopReason, timestamp: 1 }) as any;
const call = (id: string, name: string, path: string) => assistant([{ type: "toolCall", id, name, arguments: { path } }], "toolUse");
const result = (id: string, text: string) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 }) as any;
const long = "word ".repeat(400);

function sessions(): Record<string, SessionManager> {
  const turns = (s: SessionManager, from: number, to: number) => {
    for (let i = from; i < to; i++) {
      s.appendMessage(user(`ask ${i} ${long}`));
      s.appendMessage(call(`c${i}`, i % 2 ? "read" : "edit", `f${i}.ts`));
      s.appendMessage(result(`c${i}`, long));
      s.appendMessage(assistant([{ type: "text", text: `done ${i}` }]));
    }
    return s;
  };
  const plain = turns(SessionManager.inMemory("/tmp"), 0, 6);

  const compacted = turns(SessionManager.inMemory("/tmp"), 0, 4);
  compacted.appendCompaction("SUMMARY", compacted.getBranch()[8].id, 1000, { readFiles: ["old.ts"], modifiedFiles: ["old2.ts"] }, false);
  turns(compacted, 4, 8);

  const fromHook = turns(SessionManager.inMemory("/tmp"), 0, 4);
  fromHook.appendCompaction("SUMMARY", fromHook.getBranch()[8].id, 1000, { readFiles: ["old.ts"], modifiedFiles: [] }, true);
  turns(fromHook, 4, 8);

  const edited = turns(SessionManager.inMemory("/tmp"), 0, 5);
  const failed = edited.appendMessage(assistant([{ type: "text", text: `failed ${long}` }], "error"));
  edited.appendContextEdit(failed, null);

  const justCompacted = turns(SessionManager.inMemory("/tmp"), 0, 2);
  justCompacted.appendCompaction("S", justCompacted.getBranch()[4].id, 10);
  return { empty: SessionManager.inMemory("/tmp"), plain, compacted, fromHook, edited, justCompacted };
}

for (const [name, session] of Object.entries(sessions())) {
  test(`matches Pi's preparation: ${name}`, () => {
    const branch = session.getBranch();
    const kinds = new Set<boolean | undefined>();
    for (const keepRecentTokens of [0, 1, 300, 600, 900, 1100, 1500, 2500, 5000, 1_000_000]) {
      const settings = { enabled: true, reserveTokens: 1000, keepRecentTokens };
      const expected = original.prepareCompaction(branch, settings);
      const actual = prepareBranch(branch, settings, expected?.tokensBefore ?? 0);
      assert.deepEqual(actual, expected, `keepRecentTokens ${keepRecentTokens}`);
      kinds.add(expected?.isSplitTurn);
    }
    if (name === "plain") assert.ok(kinds.has(true) && kinds.has(false), "covers split and whole turns");
  });
}
