// Fixture-driven mapping tests: every captured agy 1.5.21 native tool frame
// pair becomes the Pi card it should. No agy, no Pi, no I/O.

import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { isBridgedNativeCall, planReplay, resultFor, unfinishedResult, type ReplayBuiltinName } from "../src/replay/map.js";
import { fixtureNames, loadPair } from "./helpers/native-frames.js";

const CWD = "/work";
const ALL = new Set<ReplayBuiltinName>(["read", "bash", "edit", "write"]);
const NONE = new Set<ReplayBuiltinName>();

function card(name: string, builtins: ReadonlySet<ReplayBuiltinName> = ALL) {
	const { start, end } = loadPair(name);
	const plan = planReplay(start, CWD, builtins);
	return { plan, result: resultFor(plan, start, { status: end.failed ? "failed" : "completed", output: end.output, message: end.message, diff: end.diff, frame: end.frame }, CWD), start, end };
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((c) => c.text).join("\n");

describe("replay mapping: captured frames", () => {
	test("every fixture pair loads", () => {
		const names = fixtureNames();
		expect(names).toContain("read_file.ok");
		expect(names.length).toBeGreaterThanOrEqual(10);
		for (const n of names) loadPair(n);
	});

	test("read_file maps to a read card with the file text only", () => {
		const { plan, result } = card("read_file.ok");
		assert.equal(plan.toolName, "read");
		assert.deepEqual(plan.args, { path: "notes.txt" });
		assert.equal(result.isError, false);
		assert.equal(text(result), "alpha line one\nsecond line\nthird line with alpha");
	});

	test("a failed read_file keeps the failure text and flags the card", () => {
		const { plan, result } = card("read_file.failed");
		assert.equal(plan.toolName, "read");
		assert.equal(result.isError, true);
		assert.equal(text(result), "file does not exist");
	});

	test("edit_file maps to an edit card with an inline diff", () => {
		const { plan, result } = card("edit_file.ok");
		assert.equal(plan.toolName, "edit");
		assert.deepEqual(plan.args, { path: "notes.txt", edits: [{ oldText: "alpha line one", newText: "beta line one" }] });
		assert.equal(result.isError, false);
		const diff = String(result.details?.diff);
		expect(diff).toContain("-1 alpha line one");
		expect(diff).toContain("+1 beta line one");
		assert.equal(result.details?.firstChangedLine, 1);
		expect(text(result)).toMatch(/Successfully replaced 1 block\(s\) in notes\.txt/);
	});

	test("edit_file without a diff block still shows the Target/Replacement pair", () => {
		const { start, end } = loadPair("edit_file.ok");
		const plan = planReplay(start, CWD, ALL);
		const result = resultFor(plan, start, { status: "completed", output: end.output, frame: end.frame }, CWD);
		expect(String(result.details?.diff)).toContain("+1 beta line one");
	});

	test("write_file maps to a write card carrying the written content", () => {
		const { plan, result } = card("write_file.ok");
		assert.equal(plan.toolName, "write");
		assert.deepEqual(plan.args, { path: "hello.txt", content: "hi there" });
		assert.equal(text(result), "Successfully wrote 8 bytes to hello.txt");
	});

	test("run_command maps to a bash card with the output body", () => {
		const { plan, result } = card("run_command.ok");
		assert.equal(plan.toolName, "bash");
		assert.deepEqual(plan.args, { command: "echo probe-ok && ls" });
		assert.equal(result.isError, false);
		assert.equal(text(result), "probe-ok\nhello.txt\tnotes.txt\tsub");
	});

	test("a non-zero exit fails the bash card (agy reports it as completed)", () => {
		const { plan, result } = card("run_command.exit1");
		assert.equal(plan.toolName, "bash");
		assert.equal(result.isError, true);
		expect(text(result)).toContain("ls: /definitely/not/here: No such file or directory");
		expect(text(result)).toMatch(/Command exited with code 1$/);
	});

	test("search_web, update_steps and MCP calls become neutral agy cards", () => {
		const web = card("search_web.ok");
		assert.equal(web.plan.toolName, "agy");
		assert.deepEqual(web.plan.args, { activityTitle: "web search", activitySummary: "antigravity cli" });
		assert.equal(web.result.details?.variant, "activity");

		const todo = card("update_steps.ok");
		assert.equal(todo.plan.toolName, "agy");
		assert.equal(todo.plan.args.activitySummary, "3 steps");
		expect(String(todo.result.details?.expandedText)).toContain("[ ] Wash dishes and clear sink");

		const mcp = card("call_mcp_tool.ok");
		assert.equal(mcp.plan.toolName, "agy");
		assert.equal(mcp.plan.args.activitySummary, "playwright: browser_navigate");
		expect(text(mcp.result)).toContain("Example Domain");
	});

	test("without a host for the built-in cards everything replays as agy cards", () => {
		for (const name of ["read_file.ok", "edit_file.ok", "write_file.ok", "run_command.ok"]) {
			const { plan, result } = card(name, NONE);
			assert.equal(plan.toolName, "agy", name);
			assert.equal(result.details?.variant, "activity", name);
		}
	});

	test("a built-in the host does not own falls back per tool, not wholesale", () => {
		assert.equal(card("read_file.ok", new Set(["read"])).plan.toolName, "read");
		assert.equal(card("edit_file.ok", new Set(["read"])).plan.toolName, "agy");
	});

	test("an unknown tool becomes a neutral card titled with its name", () => {
		const plan = planReplay({ name: "teleport_user", args: {}, frame: { title: "Teleport" } }, CWD, ALL);
		assert.equal(plan.toolName, "agy");
		assert.deepEqual(plan.args, { activityTitle: "teleport_user", activitySummary: "Teleport" });
		const r = resultFor(plan, { name: "teleport_user", args: {} }, { status: "failed", message: "boom" }, CWD);
		assert.equal(r.isError, true);
		assert.equal(r.details?.summary, "boom");
	});

	test("an edit with missing args degrades to a neutral card, not a schema-invalid edit", () => {
		const plan = planReplay({ name: "edit_file", args: { Path: "/work/a.txt" } }, CWD, ALL);
		assert.equal(plan.toolName, "agy");
	});

	test("paths inside the workspace show relative, others stay absolute", () => {
		const inside = planReplay({ name: "read_file", args: { Path: "/work/src/a.ts" } }, CWD, ALL);
		assert.equal(inside.args.path, "src/a.ts");
		const outside = planReplay({ name: "read_file", args: { Path: "/etc/hosts" } }, CWD, ALL);
		assert.equal(outside.args.path, "/etc/hosts");
	});

	test("bridged calls are recognised and never replayed", () => {
		const { start } = loadPair("bridge.mcp_pi-bridge");
		assert.equal(isBridgedNativeCall(start.name, start.mcpServer), true);
		assert.equal(isBridgedNativeCall("bridge_poll_result", undefined), true);
		assert.equal(isBridgedNativeCall("read_file", undefined), false);
		assert.equal(isBridgedNativeCall("call_mcp_tool", undefined), false);
	});

	test("an unfinished call gets a quiet placeholder, never an error", () => {
		const plan = planReplay({ name: "run_command", args: { CommandLine: "sleep 1" } }, CWD, ALL);
		const r = unfinishedResult(plan, true);
		assert.equal(r.isError, false);
		assert.equal(r.terminate, true);
		assert.equal(unfinishedResult(plan, false).terminate, false);
	});
});
