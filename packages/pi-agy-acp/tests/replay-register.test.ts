// Pi-side replay wiring: the consume protocol answers only agy replay ids,
// results are one-shot, the `agy` card tool never executes work, a replay id
// can never reach a built-in the host does not serve, and the `agy` tool is
// active only while an agy model is selected.

import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { REPLAY_CONSUME, REPLAY_HOST_READY, REPLAY_PRODUCER_REGISTER, registerAgyReplay } from "../src/replay/register.js";
import { planReplay, resultFor } from "../src/replay/map.js";
import { loadPair } from "./helpers/native-frames.js";

type Handler = (event: any, ctx: any) => unknown;

function fakePi(initialActive: string[] = ["read", "bash", "edit", "write"]) {
	const channels = new Map<string, Set<(d: unknown) => void>>();
	const handlers: Record<string, Handler[]> = {};
	const tools = new Map<string, any>();
	let active = [...initialActive];
	const emitted: Array<{ channel: string; data: unknown }> = [];
	const pi = {
		events: {
			on(channel: string, h: (d: unknown) => void) {
				const set = channels.get(channel) ?? new Set();
				set.add(h);
				channels.set(channel, set);
				return () => set.delete(h);
			},
			emit(channel: string, data: unknown) {
				emitted.push({ channel, data });
				for (const h of channels.get(channel) ?? []) h(data);
			},
		},
		on: (name: string, h: Handler) => {
			(handlers[name] ??= []).push(h);
		},
		registerTool: (t: any) => tools.set(t.name, t),
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => {
			active = [...names];
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		tools,
		emitted,
		get active() {
			return active;
		},
		fire: async (name: string, event: any, ctx: any = {}) => {
			let last: unknown;
			for (const h of handlers[name] ?? []) last = await h(event, ctx);
			return last;
		},
		hostReady: (names: string[]) => (pi.events as any).emit(REPLAY_HOST_READY, { protocolVersion: 1, toolNames: names }),
		consume: (toolCallId: string, toolName: string) => {
			let delivery: any;
			(pi.events as any).emit(REPLAY_CONSUME, { protocolVersion: 1, toolCallId, toolName, accept: (d: unknown) => (delivery ??= d) });
			return delivery;
		},
	};
}

function recordRead(replay: ReturnType<typeof registerAgyReplay>, id: string) {
	const { start, end } = loadPair("read_file.ok");
	const plan = planReplay(start, "/work", new Set(["read"]));
	replay.store.record(id, plan, resultFor(plan, start, { status: "completed", output: end.output, frame: end.frame }, "/work"));
}

describe("replay registration", () => {
	test("registers the neutral agy tool and announces itself as a producer on session start", async () => {
		const t = fakePi();
		registerAgyReplay(t.pi);
		assert.ok(t.tools.has("agy"));
		await t.fire("session_start", { reason: "startup" }, { model: { provider: "agy" } });
		assert.equal(t.emitted.some((e) => e.channel === REPLAY_PRODUCER_REGISTER), true);
	});

	test("answers consume requests for its own ids only, once", () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		recordRead(replay, "agy-replay-x-1");
		assert.equal(t.consume("cursor-replay-9", "read"), undefined, "foreign ids are left to their producer");
		const d = t.consume("agy-replay-x-1", "read");
		assert.equal(d.isError, false);
		assert.equal(d.result.terminate, false);
		expect(d.result.content[0].text).toContain("alpha line one");
		assert.equal(t.consume("agy-replay-x-1", "read"), undefined, "one-shot");
	});

	test("a built-in name mismatch is delivered as an error, not as the wrong card", () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		recordRead(replay, "agy-replay-x-2");
		const d = t.consume("agy-replay-x-2", "bash");
		assert.equal(d.isError, true);
	});

	test("the agy tool serves a recorded result and never executes work", async () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		const plan = planReplay({ name: "search_web", args: { query: "q" } }, "/work", new Set());
		replay.store.record("agy-replay-n-1", plan, resultFor(plan, { name: "search_web", args: { query: "q" } }, { status: "completed" }, "/work"));
		const tool = t.tools.get("agy");
		const out = await tool.execute("agy-replay-n-1", {});
		assert.equal(out.terminate, false);
		await assert.rejects(() => tool.execute("agy-replay-n-1", {}), /No recorded agy activity/);
		await assert.rejects(() => tool.execute("call_1", {}), /No recorded agy activity/);
	});

	test("a failed recorded result is an error result that keeps terminate, not a throw", async () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		const start = { name: "search_web", args: { query: "q" } };
		const plan = planReplay(start, "/work", new Set());
		replay.store.record("agy-replay-n-2", plan, resultFor(plan, start, { status: "failed", message: "rate limited" }, "/work", true));
		const result = await t.tools.get("agy").execute("agy-replay-n-2", {});
		assert.equal(result.isError, true);
		assert.equal(result.terminate, true, "a thrown error would have dropped terminate");
		expect(result.content[0].text).toContain("rate limited");
	});

	test("M2: built-ins owned by the approval gate replay as neutral cards, not host cards", async () => {
		const t = fakePi();
		const gateTool = { name: "bash", parameters: { properties: { __agyGate: {} } } };
		(t.pi as any).getAllTools = () => [gateTool, { name: "read", parameters: {} }, { name: "edit", parameters: {} }, { name: "write", parameters: {} }];
		const replay = registerAgyReplay(t.pi);
		await t.fire("session_start", { reason: "startup" }, { model: { provider: "agy" } });
		t.hostReady(["read", "bash", "edit", "write"]);
		assert.deepEqual([...replay.availability().builtins].sort(), ["edit", "read", "write"]);
		// A bash replay id must not pass the guard even with a recorded result.
		const start = { name: "run_command", args: { CommandLine: "echo hi" } };
		const plan = planReplay(start, "/work", new Set(["bash"]));
		replay.store.record("agy-replay-m2-1", plan, resultFor(plan, start, { status: "completed", output: "hi" }, "/work"));
		const blocked = (await t.fire("tool_call", { toolCallId: "agy-replay-m2-1", toolName: "bash", input: {} })) as { block?: boolean };
		assert.equal(blocked?.block, true);
	});

	test("tool_call guard blocks a replay id the host does not serve", async () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		recordRead(replay, "agy-replay-g-1");
		// No host announced: the real read must not run.
		const blocked = (await t.fire("tool_call", { toolCallId: "agy-replay-g-1", toolName: "read", input: {} })) as { block?: boolean };
		assert.equal(blocked?.block, true);
		// Host owns read and a result is recorded: allowed (the host consumes it).
		t.hostReady(["read", "bash", "edit", "write"]);
		assert.equal(await t.fire("tool_call", { toolCallId: "agy-replay-g-1", toolName: "read", input: {} }), undefined);
		// Host owns it but nothing recorded: blocked.
		const noRecord = (await t.fire("tool_call", { toolCallId: "agy-replay-g-2", toolName: "read", input: {} })) as { block?: boolean };
		assert.equal(noRecord?.block, true);
		// Ordinary Pi calls and the neutral tool pass untouched.
		assert.equal(await t.fire("tool_call", { toolCallId: "call_1", toolName: "bash", input: {} }), undefined);
		assert.equal(await t.fire("tool_call", { toolCallId: "agy-replay-g-3", toolName: "agy", input: {} }), undefined);
	});

	test("availability needs the host announcement and the tool to be active", async () => {
		const t = fakePi(["read", "bash", "edit"]);
		const replay = registerAgyReplay(t.pi);
		await t.fire("session_start", {}, { model: { provider: "agy" } });
		assert.deepEqual([...replay.availability().builtins], []);
		assert.equal(replay.availability().neutral, true);
		t.hostReady(["read", "bash", "edit", "write", "grep"]);
		// write is announced but inactive; grep is not a replay target.
		assert.deepEqual([...replay.availability().builtins].sort(), ["bash", "edit", "read"]);
		await t.fire("session_shutdown", {});
		assert.deepEqual([...replay.availability().builtins], []);
	});

	test("the agy tool is active only while an agy model is selected", async () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		assert.equal(replay.availability().neutral, false);
		await t.fire("model_select", { model: { provider: "agy" } });
		assert.equal(t.active.includes("agy"), true);
		assert.equal(replay.availability().neutral, true);
		await t.fire("model_select", { model: { provider: "anthropic" } });
		assert.equal(t.active.includes("agy"), false);
		assert.equal(replay.availability().neutral, false);
	});

	test("a stale Pi handle turns replay off instead of throwing", () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		(t.pi as any).getActiveTools = () => {
			throw new Error("stale");
		};
		assert.equal(replay.availability().neutral, false);
	});

	test("N7: session shutdown disposes the event listeners; a new session takes them up again", async () => {
		const t = fakePi();
		const replay = registerAgyReplay(t.pi);
		recordRead(replay, "agy-replay-x-3");
		await t.fire("session_shutdown", {});
		assert.equal(t.consume("agy-replay-x-3", "read"), undefined, "no listener after shutdown");
		await t.fire("session_start", { reason: "startup" }, { model: { provider: "agy" } });
		recordRead(replay, "agy-replay-x-4");
		assert.equal(t.consume("agy-replay-x-4", "read")?.isError, false, "listeners are back on the next session");
	});
});
