import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextLimit, settle, shouldPrepare, staleReason, type Job, type State } from "../../extensions/compaction-model/background.js";
import { createFileOps, fileLists, formatFileLists } from "../../extensions/compaction-model/prepare.js";
import { runModels } from "../../extensions/compaction-model/run-models.js";
import { customRequest, loadPrompt } from "../../extensions/compaction-model/summarize.js";

const job: Job = { tipId: "c", firstKeptEntryId: "b", startedAt: 0, startedTokens: 55_000 };
const entry = (id: string, extra: object = { type: "message" }) => ({ id, ...extra }) as any;
const branch = [entry("a"), entry("b"), entry("c")];

test("preparation starts once at the threshold, and after a failure only 5% later", () => {
  const at = (tokens: number) => ({ tokens, contextWindow: 100_000 });
  assert.equal(shouldPrepare({ kind: "idle" }, at(54_999), 55), false);
  assert.equal(shouldPrepare({ kind: "idle" }, at(55_000), 55), true);
  assert.equal(shouldPrepare({ kind: "idle" }, at(90_000), undefined), false);
  assert.equal(shouldPrepare({ kind: "preparing", job }, at(60_000), 55), false);
  assert.equal(shouldPrepare({ kind: "ready", job, result: 1, readyAt: 1 }, at(60_000), 55), false);
  const cooldown: State<unknown> = { kind: "cooldown", failedAtTokens: 55_000, error: "x", attempts: [] };
  assert.equal(shouldPrepare(cooldown, at(59_999), 55), false);
  assert.equal(shouldPrepare(cooldown, at(60_000), 55), true);
});

test("only the running job can change the state", () => {
  const preparing: State<string> = { kind: "preparing", job };
  assert.deepEqual(settle(preparing, job, { kind: "done", result: "s" }, 9), { kind: "ready", job, result: "s", readyAt: 9 });
  assert.deepEqual(settle(preparing, job, { kind: "failed", error: "e", attempts: [] }, 9), { kind: "cooldown", failedAtTokens: 55_000, error: "e", attempts: [] });
  assert.equal(settle(preparing, { ...job }, { kind: "done", result: "late" }, 9), preparing);
});

test("a summary is valid only for the branch it was made from", () => {
  assert.equal(staleReason(job, branch), undefined);
  assert.equal(staleReason(job, [...branch, entry("d")]), undefined, "later turns are kept");
  assert.match(staleReason(job, [entry("a"), entry("x")])!, /branch changed/);
  assert.match(staleReason(job, [...branch, entry("k", { type: "compaction" })])!, /compacted/);
  const edit = (targetId: string) => entry("e", { type: "context_edit", targetId, replacement: null });
  assert.match(staleReason(job, [...branch, edit("a")])!, /edited/);
  assert.equal(staleReason(job, [...branch, edit("b")]), undefined, "an edit after the cut is still seen by the model");
});

test("the fit limit is the lower of the hard threshold and Pi's own", () => {
  assert.equal(contextLimit(100_000, 70, { enabled: true, reserveTokens: 16_000 }), 70_000);
  assert.equal(contextLimit(100_000, 70, { enabled: true, reserveTokens: 40_000 }), 60_000);
  assert.equal(contextLimit(100_000, undefined, { enabled: true, reserveTokens: 16_000 }), 84_000);
  assert.equal(contextLimit(100_000, 70, { enabled: false, reserveTokens: 40_000 }), 70_000);
});

const list = [{ model: "a/1" }, { model: "b/2" }];

test("models run in order until one works", async () => {
  const signal = new AbortController().signal;
  const outcome = await runModels(list, { timeoutMs: 1000, signal }, async (m) => { if (m.model === "a/1") throw new Error("502"); return "ok"; });
  assert.equal(outcome.kind === "done" && outcome.model, "b/2");
  assert.deepEqual(outcome.attempts.map((a) => a.error), ["502", undefined]);
  const failed = await runModels(list, { timeoutMs: 1000, signal }, async () => { throw new Error("no"); });
  assert.equal(failed.kind === "failed" && failed.error, "a/1: no; b/2: no");
});

test("a model that ignores its signal still times out, and an abort stops the list", async () => {
  const tried: string[] = [];
  const hang = (m: { model: string }) => { tried.push(m.model); return new Promise<string>(() => {}); };
  const slow = await runModels(list.slice(0, 1), { timeoutMs: 20, signal: new AbortController().signal }, hang);
  assert.match(slow.kind === "failed" ? slow.error : "", /timed out after 0.02s/);
  tried.length = 0;
  const controller = new AbortController();
  const run = runModels(list, { timeoutMs: 1000, signal: controller.signal }, hang);
  controller.abort();
  assert.equal((await run).kind, "aborted");
  assert.deepEqual(tried, ["a/1"]);
});

test("a custom prompt covers history and split turn in one request", () => {
  const user = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as any;
  const preparation = { messagesToSummarize: [user("old turn")], turnPrefixMessages: [user("split turn")], previousSummary: "EARLIER" } as any;
  const text = customRequest(preparation, "MY PROMPT", "focus on tests");
  for (const part of ["EARLIER", "old turn", "split turn", "MY PROMPT", "Do not call any tool", "Additional focus: focus on tests"]) assert.ok(text.includes(part), part);
  assert.ok(!customRequest({ ...preparation, previousSummary: undefined }, "P").includes("previous-summary"));
});

test("promptFile is read, and a missing one warns", () => {
  const file = join(mkdtempSync(join(tmpdir(), "prompt-")), "p.md");
  writeFileSync(file, "  hello\n");
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  assert.equal(loadPrompt({ promptFile: file }, warn), "hello");
  assert.equal(loadPrompt({ promptFile: `${file}.no` }, warn), undefined);
  assert.match(warnings.join(), /ENOENT.*using Pi's prompt/);
});

test("file lists merge, and a modified file is never listed as read", () => {
  const a = createFileOps(); a.read.add("x").add("y");
  const b = createFileOps(); b.edited.add("x"); b.written.add("z");
  const lists = fileLists([a, b]);
  assert.deepEqual(lists, { readFiles: ["y"], modifiedFiles: ["x", "z"] });
  assert.equal(formatFileLists(lists), "\n\n<read-files>\ny\n</read-files>\n\n<modified-files>\nx\nz\n</modified-files>");
});
