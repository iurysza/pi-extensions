// Native tool replay through the provider: ordering with text, the toolUse
// round trip, continuation, de-duplication of bridged calls, flush rules and
// the fallback when Pi cannot render a replay card. A scripted fake driver
// stands in for `agy acp`; the activities come from the captured frames.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import {
	normalizeContext,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ToolRoundTrips, collectToolResults, createStreamSimple, type NativeDisplayEvent } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverActivity, DriverTurnRequest, TurnDriver, TurnHandle } from "../src/driver-types.js";
import { ReplayStore, type ReplayAvailability } from "../src/replay/store.js";
import { TurnRetention } from "../src/replay/peek.js";
import { ReplayBook } from "../src/replay/turn.js";
import type { AgyReplay } from "../src/replay/register.js";
import { loadPair } from "./helpers/native-frames.js";

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.6 Flash (Medium)",
	api: "agy-bridge" as Api,
	provider: "agy",
	baseUrl: "agy-bridge://agy",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const ALL: ReplayAvailability = { neutral: true, builtins: new Set(["read", "bash", "edit", "write"]) };
const NEUTRAL_ONLY: ReplayAvailability = { neutral: true, builtins: new Set() };
const OFF: ReplayAvailability = { neutral: false, builtins: new Set() };

/** A driver whose single live turn is a queue the test feeds. */
function scriptedDriver() {
	const queue: Array<DriverActivity | null> = [];
	const waiters: Array<() => void> = [];
	let settle!: (o: { status: "OK"; response: string; finished: true; aborted: false }) => void;
	const outcome = new Promise<{ status: "OK"; response: string; finished: true; aborted: false }>((r) => (settle = r));
	const handle: TurnHandle = {
		id: "scripted",
		outcome: outcome as TurnHandle["outcome"],
		next: async () => {
			for (;;) {
				if (queue.length > 0) return queue.shift() ?? null;
				await new Promise<void>((r) => waiters.push(r));
			}
		},
		pushExternal: () => {},
	};
	let runs = 0;
	let active = false;
	const driver = {
		get activeHandle() {
			return active ? handle : null;
		},
		reentry: () => (active ? handle : null),
		kickIdle: () => {},
		snapshot: () => ({ conversationId: undefined }),
		run: async (_req: DriverTurnRequest) => {
			runs += 1;
			active = true;
			return handle;
		},
	} as unknown as TurnDriver;
	return {
		driver,
		get runs() {
			return runs;
		},
		push(...a: Array<DriverActivity | null>) {
			queue.push(...a);
			for (const w of waiters.splice(0)) w();
		},
		end(response = "") {
			active = false;
			settle({ status: "OK", response, finished: true, aborted: false });
			queue.push(null);
			for (const w of waiters.splice(0)) w();
		},
	};
}

function startOf(name: string): DriverActivity {
	const { start } = loadPair(name);
	return { type: "tool_start", name: start.name, args: start.args, mcpServer: start.mcpServer, toolCallId: start.toolCallId, frame: start.frame };
}

function doneOf(name: string): DriverActivity {
	const { start, end } = loadPair(name);
	if (end.failed) return { type: "tool_error", name: start.name, message: end.message ?? "failed", mcpServer: start.mcpServer, toolCallId: end.toolCallId, frame: end.frame };
	return { type: "tool_done", name: start.name, args: start.args, output: end.output, diff: end.diff, mcpServer: start.mcpServer, toolCallId: end.toolCallId, frame: end.frame };
}

function userContext(prompt: string): TranscriptContext {
	return normalizeContext({ systemPrompt: undefined, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
}

function replayDeps(availability: ReplayAvailability): AgyReplay {
	const retention = new TurnRetention();
	const book = new ReplayBook();
	return {
		store: new ReplayStore(),
		book,
		availability: () => availability,
		retain: (ids, peek) => retention.retain(ids, peek),
		reclaim: (ids) => retention.reclaim(ids),
		holds: (ids) => retention.holds(ids),
		release: () => {
			retention.clear();
			book.clear();
		},
	};
}

function setup(availability: ReplayAvailability, onNativeEvent?: (e: NativeDisplayEvent) => void, pendingCompactionHandoff?: Set<string>) {
	const script = scriptedDriver();
	const rt = new ToolRoundTrips(script.driver);
	const replay = replayDeps(availability);
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
		store: new SessionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-")), "sessions.json")),
		driver: script.driver,
		roundTrips: rt,
		replay,
		onNativeEvent,
		pendingCompactionHandoff,
	});
	const run = (context: TranscriptContext) => streamSimple(model, context, { cwd: "/work" } as unknown as SimpleStreamOptions);
	return { script, rt, replay, run };
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const ev of stream) events.push(ev);
	return events;
}

const types = (events: AssistantMessageEvent[]): string[] => events.map((e) => e.type);
const final = (events: AssistantMessageEvent[]): AssistantMessage => {
	const last = events[events.length - 1]!;
	if (last.type === "done") return last.message;
	if (last.type === "error") return last.error;
	throw new Error(`unexpected last event ${last.type}`);
};
const toolCalls = (m: AssistantMessage) => m.content.filter((c) => c.type === "toolCall") as Array<{ type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }>;

function continuation(first: AssistantMessage, prompt: string, ids: string[]): TranscriptContext {
	const messages: Message[] = [
		{ role: "user", content: prompt, timestamp: Date.now() },
		first as unknown as Message,
		...ids.map((id) => ({ role: "toolResult", toolCallId: id, toolName: "x", content: [{ type: "text", text: "shown" }], isError: false, timestamp: Date.now() }) as unknown as Message),
	];
	return normalizeContext({ systemPrompt: undefined, messages });
}

describe("native tool replay through the provider", () => {
	test("text, then a read card that opens at start and parks on done, in order", async () => {
		const { script, run } = setup(ALL);
		const stream = run(userContext("read notes"));
		script.push({ type: "text", delta: "Looking." }, startOf("read_file.ok"), doneOf("read_file.ok"));
		const events = await drain(stream);
		const t = types(events);
		// Text closes before the tool block opens; the card exists before done.
		expect(t.indexOf("text_end")).toBeLessThan(t.indexOf("toolcall_start"));
		expect(t.indexOf("toolcall_end")).toBeLessThan(t.length - 1);
		assert.equal(t[t.length - 1], "done");
		const msg = final(events);
		assert.equal(msg.stopReason, "toolUse");
		const calls = toolCalls(msg);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.name, "read");
		assert.match(calls[0]!.id, /^agy-replay-/);
		assert.deepEqual(calls[0]!.arguments, { path: "notes.txt" });
		assert.equal(msg.content[0]?.type, "text");
	});

	test("the recorded result is served once, and the turn continues without a new prompt", async () => {
		const { script, replay, run } = setup(ALL);
		const first = final(await (async () => {
			const s = run(userContext("read notes"));
			script.push(startOf("read_file.ok"), doneOf("read_file.ok"));
			return drain(s);
		})());
		const id = toolCalls(first)[0]!.id;
		const item = replay.store.consume(id);
		assert.equal(item?.toolName, "read");
		assert.equal(item?.result.isError, false);
		assert.equal(item?.result.terminate, false);
		assert.equal(replay.store.consume(id), undefined);

		// Pi executed the card; the next provider call re-attaches to the live turn.
		const next = run(continuation(first, "read notes", [id]));
		script.push({ type: "text", delta: "The first line is alpha." });
		script.end("The first line is alpha.");
		const events = await drain(next);
		assert.equal(script.runs, 1, "no second driver.run: the live turn is re-used");
		const msg = final(events);
		assert.equal(msg.stopReason, "stop");
		assert.equal((msg.content[0] as { text: string }).text, "The first line is alpha.");
	});

	test("two parallel calls park once, after the last one finishes", async () => {
		const { script, run } = setup(ALL);
		const stream = run(userContext("go"));
		const read = loadPair("read_file.ok");
		const shell = loadPair("run_command.ok");
		script.push(startOf("read_file.ok"), startOf("run_command.ok"), doneOf("run_command.ok"));
		// Not parked yet: the read is still running.
		script.push({ type: "text", delta: "waiting" });
		script.push(doneOf("read_file.ok"));
		const events = await drain(stream);
		const msg = final(events);
		assert.equal(msg.stopReason, "toolUse");
		assert.deepEqual(toolCalls(msg).map((c) => c.name), ["read", "bash"]);
		// The text that arrived while the calls ran lands after the cards, in order.
		assert.deepEqual(msg.content.map((c) => c.type), ["toolCall", "toolCall", "text"]);
		assert.equal(read.start.toolCallId.length > 0 && shell.start.toolCallId.length > 0, true);
	});

	test("a bridged call is dropped from replay and keeps its real toolUse path", async () => {
		const events: NativeDisplayEvent[] = [];
		const { script, run } = setup(ALL, (e) => events.push(e));
		const stream = run(userContext("echo"));
		script.push(startOf("bridge.mcp_pi-bridge"), doneOf("bridge.mcp_pi-bridge"), startOf("read_file.ok"), doneOf("read_file.ok"));
		const out = await drain(stream);
		const msg = final(out);
		// Only the native read became a replay card.
		assert.deepEqual(toolCalls(msg).map((c) => c.name), ["read"]);
		// The bridged frames still reach the legacy hook (which drops them): no double card.
		assert.equal(events.filter((e) => e.mcpServer === "pi-bridge").length, 2);
	});

	test("a bridge park flushes unfinished cards with non-terminating placeholders", async () => {
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("mix"));
		script.push(startOf("run_command.ok"), { type: "bridge_call", callId: "bridge-1", name: "read", args: { path: "a" } });
		const msg = final(await drain(stream));
		assert.equal(msg.stopReason, "toolUse");
		const calls = toolCalls(msg);
		assert.deepEqual(calls.map((c) => c.name), ["bash", "read"]);
		const item = replay.store.consume(calls[0]!.id);
		assert.equal(item?.result.terminate, false);
		assert.match(item?.result.content[0]?.text ?? "", /still running/);
	});

	test("a turn that ends with an unfinished card tells Pi not to call back", async () => {
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("end"));
		script.push(startOf("run_command.ok"));
		script.end("done");
		const events = await drain(stream);
		const msg = final(events);
		assert.equal(msg.stopReason, "stop");
		const calls = toolCalls(msg);
		assert.equal(calls.length, 1);
		assert.equal(replay.store.consume(calls[0]!.id)?.result.terminate, true);
	});

	test("duplicate tool_call frames open one card", async () => {
		const { script, run } = setup(ALL);
		const stream = run(userContext("dup"));
		script.push(startOf("read_file.ok"), startOf("read_file.ok"), doneOf("read_file.ok"));
		const msg = final(await drain(stream));
		assert.equal(toolCalls(msg).length, 1);
	});

	test("failed and exit-code failures replay as failed cards", async () => {
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("fail"));
		script.push(startOf("read_file.failed"), doneOf("read_file.failed"));
		const msg = final(await drain(stream));
		const item = replay.store.consume(toolCalls(msg)[0]!.id);
		assert.equal(item?.result.isError, true);
	});

	test("without a built-in host every native call replays as the neutral agy card", async () => {
		const { script, run } = setup(NEUTRAL_ONLY);
		const stream = run(userContext("neutral"));
		script.push(startOf("edit_file.ok"), doneOf("edit_file.ok"));
		const msg = final(await drain(stream));
		const calls = toolCalls(msg);
		assert.deepEqual(calls.map((c) => c.name), ["agy"]);
		assert.equal(calls[0]!.arguments.activityTitle, "edit_file");
	});

	test("when Pi cannot render replay cards the legacy status entries are used", async () => {
		const events: NativeDisplayEvent[] = [];
		const { script, run } = setup(OFF, (e) => events.push(e));
		const stream = run(userContext("off"));
		script.push(startOf("read_file.ok"), doneOf("read_file.ok"), { type: "text", delta: "ok" });
		script.end("ok");
		const out = await drain(stream);
		const msg = final(out);
		assert.equal(msg.stopReason, "stop");
		assert.equal(toolCalls(msg).length, 0);
		assert.deepEqual(events.map((e) => e.status), ["started", "completed"]);
	});

	test("ephemeral helper turns never replay", async () => {
		const ctx = userContext("summarize");
		// Ephemeral = cacheRetention none (pi summaries, cache warming).
		const script2 = scriptedDriver();
		const rt = new ToolRoundTrips(script2.driver);
		const streamSimple = createStreamSimple({
			entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
			store: new SessionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-")), "sessions.json")),
			driver: script2.driver,
			roundTrips: rt,
			replay: replayDeps(ALL),
		});
		const s = streamSimple(model, ctx, { cwd: "/work", cacheRetention: "none" } as unknown as SimpleStreamOptions);
		script2.push(startOf("read_file.ok"), doneOf("read_file.ok"));
		script2.end("summary");
		const msg = final(await drain(s));
		assert.equal(toolCalls(msg).length, 0);
		assert.equal(msg.stopReason, "stop");
	});

	test("the card is on the stream while the tool is still running", async () => {
		const { script, run } = setup(ALL);
		const stream = run(userContext("slow"));
		script.push(startOf("run_command.ok"));
		const seen: string[] = [];
		let doneSent = false;
		for await (const ev of stream) {
			seen.push(ev.type);
			if (ev.type === "toolcall_end" && !doneSent) {
				// Only now does the tool finish: the card was already visible.
				doneSent = true;
				assert.equal(seen.includes("done"), false);
				script.push(doneOf("run_command.ok"));
			}
		}
		assert.equal(seen[seen.length - 1], "done");
		assert.equal(doneSent, true);
	});
});

describe("replay continuation and card timing (round 1)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test("F1: a turn that settles before Pi comes back is still re-attached, and its reply is read", async () => {
		const { script, rt, replay, run } = setup(ALL);
		const first = final(await (async () => {
			const s = run(userContext("run it"));
			script.push(startOf("run_command.ok"), doneOf("run_command.ok"));
			return drain(s);
		})());
		const ids = toolCalls(first).map((c) => c.id);
		// agy keeps working while a slow tool_call hook delays Pi: it streams the
		// answer and settles. main.ts onTurnEnd then fails the turn's parks.
		script.push({ type: "text", delta: "All done." });
		script.end("All done.");
		rt.failAll("antigravity turn ended with an unresolved pi tool call", { keepReplay: true });
		for (const id of ids) assert.ok(rt.pendingIds.includes(id), "replay ids survive turn end");
		replay.store.consume(ids[0]!);

		const next = run(continuation(first, "run it", ids));
		const msg = final(await drain(next));
		assert.equal(script.runs, 1, "no resume prompt: no second driver.run");
		assert.equal(msg.stopReason, "stop");
		assert.equal((msg.content[0] as { text: string }).text, "All done.");
	});

	test("F1: a fresh pass drops stale parked replay ids", async () => {
		const { script, rt, run } = setup(ALL);
		const first = final(await (async () => {
			const s = run(userContext("one"));
			script.push(startOf("run_command.ok"), doneOf("run_command.ok"));
			return drain(s);
		})());
		script.end("");
		rt.failAll("turn ended", { keepReplay: true });
		assert.equal(rt.pendingIds.length, 1);
		const s2 = run(userContext("two"));
		script.push({ type: "text", delta: "hi" });
		script.end("hi");
		await drain(s2);
		assert.equal(rt.pendingIds.length, 0);
		assert.equal(toolCalls(first).length, 1);
	});

	test("F2: finished cards are not held for a slow sibling past the bound", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("bg"));
		const events: AssistantMessageEvent[] = [];
		const done = (async () => {
			for await (const ev of stream) events.push(ev);
		})();
		// A long command stays open; a quick one finishes.
		script.push(startOf("run_command.exit1"), startOf("read_file.ok"), doneOf("read_file.ok"));
		await vi.advanceTimersByTimeAsync(1000);
		assert.equal(events.some((e) => e.type === "done"), false, "still inside the bound");
		await vi.advanceTimersByTimeAsync(2500);
		await done;
		const msg = final(events);
		assert.equal(msg.stopReason, "toolUse");
		const calls = toolCalls(msg);
		assert.deepEqual(calls.map((c) => c.name), ["bash", "read"]);
		const slow = replay.store.consume(calls[0]!.id);
		assert.equal(slow?.result.isError, false);
		assert.match(slow?.result.content[0]?.text ?? "", /still running/);
		assert.equal(slow?.result.terminate, false);
		assert.doesNotMatch(replay.store.consume(calls[1]!.id)?.result.content[0]?.text ?? "", /still running/);

		// Pi ran the message; the slow command ends later and shows as a new card.
		const next = run(continuation(msg, "bg", calls.map((c) => c.id)));
		script.push(doneOf("run_command.exit1"));
		const second = final(await drain(next));
		assert.equal(second.stopReason, "toolUse");
		const follow = toolCalls(second);
		assert.deepEqual(follow.map((c) => c.name), ["bash"]);
		assert.notEqual(follow[0]!.id, calls[0]!.id);
		const real = replay.store.consume(follow[0]!.id);
		assert.equal(real?.result.isError, true, "the real (failed) result lands on the follow-up card");
		assert.equal(script.runs, 1);
	});

	test("F3: a card open at a bridge park gets a still running result and a follow-up card", async () => {
		const events: NativeDisplayEvent[] = [];
		const { script, rt, replay, run } = setup(ALL, (e) => events.push(e));
		const stream = run(userContext("mix"));
		script.push(startOf("run_command.ok"), { type: "bridge_call", callId: "bridge-1", name: "read", args: { path: "a" } });
		const first = final(await drain(stream));
		rt.track("bridge-1", "read"); // the MCP bridge parks the call itself
		const ids = toolCalls(first).map((c) => c.id);
		assert.match(replay.store.consume(ids[0]!)?.result.content[0]?.text ?? "", /still running/);

		// The bridge result comes back; the native command ends afterwards.
		const next = run(continuation(first, "mix", ids));
		script.push(doneOf("run_command.ok"));
		const second = final(await drain(next));
		const follow = toolCalls(second);
		assert.deepEqual(follow.map((c) => c.name), ["bash"]);
		const real = replay.store.consume(follow[0]!.id);
		assert.match(real?.result.content[0]?.text ?? "", /probe-ok/);
		assert.equal(events.length, 0, "no legacy agy-native-event entry");
	});

	test("F3: an end frame with a foreign id is never adopted while two cards are open", async () => {
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("two"));
		script.push(startOf("run_command.ok"), startOf("read_file.ok"));
		const stray = doneOf("read_file.failed");
		script.push(stray, doneOf("read_file.ok"), doneOf("run_command.ok"));
		const msg = final(await drain(stream));
		const read = toolCalls(msg).find((c) => c.name === "read")!;
		assert.equal(replay.store.consume(read.id)?.result.isError, false, "the stray failure did not land on a card");
	});

	test("terminate: at turn end every card of the last message asks Pi not to call back", async () => {
		const { script, replay, run } = setup(ALL);
		const stream = run(userContext("end"));
		script.push(startOf("read_file.ok"), startOf("run_command.ok"), doneOf("read_file.ok"));
		script.end("done");
		const calls = toolCalls(final(await drain(stream)));
		assert.equal(calls.length, 2);
		for (const c of calls) assert.equal(replay.store.consume(c.id)?.result.terminate, true);
	});

	test("M1: park, abort, then a fresh prompt dispatches a new agy turn", async () => {
		const { script, rt, run } = setup(ALL);
		const first = final(await (async () => {
			const s = run(userContext("one"));
			script.push(startOf("run_command.ok"), doneOf("run_command.ok"));
			return drain(s);
		})());
		const ids = toolCalls(first).map((c) => c.id);
		// Pi aborts before it calls back: the turn ends aborted, and the old
		// replay ids are still in the transcript. (main.ts drops the ids and the
		// retained handle on an aborted turn end and on agent_end; this checks the
		// provider does not depend on that.)
		rt.failAll("turn ended", { keepReplay: true });
		const aborted = { ...first, stopReason: "aborted", content: [], errorMessage: "aborted" } as unknown as Message;
		const second = normalizeContext({
			systemPrompt: undefined,
			messages: [
				{ role: "user", content: "one", timestamp: 1 } as Message,
				first as unknown as Message,
				...ids.map((id) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "x" }], isError: false, timestamp: 2 }) as unknown as Message),
				aborted,
				{ role: "user", content: "two", timestamp: 3 } as Message,
			],
		});
		const s2 = run(second);
		script.push({ type: "text", delta: "TWO" });
		script.end("TWO");
		const msg = final(await drain(s2));
		assert.equal(script.runs, 2, "a new agy turn was dispatched");
		assert.equal(msg.stopReason, "stop");
		assert.equal((msg.content[0] as { text: string }).text, "TWO");
	});

	test("M1: only replay results after the last assistant message count", () => {
		const msgs = [
			{ role: "assistant", content: [] },
			{ role: "toolResult", toolCallId: "agy-replay-old-1", content: [{ type: "text", text: "a" }], isError: false },
			{ role: "assistant", content: [] },
			{ role: "toolResult", toolCallId: "agy-replay-new-1", content: [{ type: "text", text: "b" }], isError: false },
			{ role: "toolResult", toolCallId: "bridge-9", content: [{ type: "text", text: "c" }], isError: false },
		] as unknown as Message[];
		const got = collectToolResults(msgs, ["agy-replay-old-1", "agy-replay-new-1", "bridge-9"]).map((r) => r.toolCallId);
		assert.deepEqual(got, ["agy-replay-new-1", "bridge-9"]);
	});

	test("G4: settle, compact, continue: the reply agy streamed after the park is not lost", async () => {
		// The session key is derived from the options; an armed set answers for any.
		class ArmedSet extends Set<string> {
			armed = false;
			override has(): boolean {
				return this.armed;
			}
		}
		const handoff = new ArmedSet();
		const { script, rt, replay, run } = setup(ALL, undefined, handoff);
		const first = final(await (async () => {
			const s = run(userContext("long task"));
			script.push(startOf("run_command.ok"), doneOf("run_command.ok"));
			return drain(s);
		})());
		const ids = toolCalls(first).map((c) => c.id);
		// agy finishes while Pi compacts between the tool batches; compaction
		// rotates the conversation and arms the one-shot handoff.
		script.push({ type: "text", delta: "Final answer." });
		script.end("Final answer.");
		rt.failAll("turn ended", { keepReplay: true });
		handoff.armed = true;
		replay.store.consume(ids[0]!);
		const next = run(continuation(first, "long task", ids));
		const msg = final(await drain(next));
		assert.equal(script.runs, 1, "no agy dispatch for the continuation");
		assert.equal(msg.stopReason, "stop");
		assert.equal((msg.content[0] as { text: string }).text, "Final answer.");
	});

	test("hold bound: text still arriving postpones the park", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const { script, run } = setup(ALL);
		const stream = run(userContext("bg"));
		const events: AssistantMessageEvent[] = [];
		const done = (async () => {
			for await (const ev of stream) events.push(ev);
		})();
		script.push(startOf("run_command.exit1"), startOf("read_file.ok"), doneOf("read_file.ok"));
		await vi.advanceTimersByTimeAsync(2800);
		script.push({ type: "text", delta: "Meanwhile, " });
		await vi.advanceTimersByTimeAsync(400); // past the 3 s bound, text is fresh
		assert.equal(events.some((e) => e.type === "done"), false, "no park while text is mid-stream");
		script.push({ type: "text", delta: "I looked at the file." });
		await vi.advanceTimersByTimeAsync(2000);
		await done;
		const msg = final(events);
		assert.equal(msg.stopReason, "toolUse");
		const text = msg.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("");
		assert.equal(text, "Meanwhile, I looked at the file.", "the sentence was not split across messages");
	});

	test("a continuation message does not start with blank lines", async () => {
		const { script, run } = setup(ALL);
		const first = final(await (async () => {
			const s = run(userContext("go"));
			script.push(startOf("run_command.ok"), doneOf("run_command.ok"));
			return drain(s);
		})());
		const ids = toolCalls(first).map((c) => c.id);
		const next = run(continuation(first, "go", ids));
		script.push({ type: "text", delta: "\n\n" }, { type: "text", delta: "\nThe command finished." });
		script.end("The command finished.");
		const msg = final(await drain(next));
		assert.equal((msg.content[0] as { text: string }).text, "The command finished.");
	});

	test("park, compaction recycle, continue: a new dispatch with the compaction resume prompt", async () => {
		// Compaction waits 60 s for the turn, gives up and closes it: the turn
		// settles with an error and the conversation is rotated. The retained
		// handle is dead, so the next pass must dispatch, not continue.
		const turns: Array<{ push: (...a: Array<DriverActivity | null>) => void; settle: (o: object) => void }> = [];
		const prompts: string[] = [];
		let active: TurnHandle | null = null;
		const makeTurn = () => {
			const queue: Array<DriverActivity | null> = [];
			const waiters: Array<() => void> = [];
			let settle!: (o: object) => void;
			const outcome = new Promise<object>((r) => (settle = r));
			const wake = () => {
				for (const w of waiters.splice(0)) w();
			};
			const handle = {
				id: `t${turns.length + 1}`,
				outcome,
				next: async () => {
					for (;;) {
						if (queue.length > 0) return queue.shift() ?? null;
						await new Promise<void>((r) => waiters.push(r));
					}
				},
				pushExternal: () => {},
			} as unknown as TurnHandle;
			const turn = {
				handle,
				push: (...a: Array<DriverActivity | null>) => {
					queue.push(...a);
					wake();
				},
				settle: (o: object) => {
					settle(o);
					queue.push(null);
					wake();
				},
			};
			turns.push(turn);
			return turn;
		};
		const driver = {
			get activeHandle() {
				return active;
			},
			reentry: () => active,
			kickIdle: () => {},
			snapshot: () => ({ conversationId: undefined }),
			run: async (req: DriverTurnRequest) => {
				prompts.push(String(req.prompt));
				const t = makeTurn();
				active = t.handle;
				if (turns.length > 1) {
					t.push({ type: "text", delta: "resumed after compaction" });
					active = null;
					t.settle({ status: "OK", response: "resumed after compaction", finished: true, aborted: false, conversationId: "conv-2" });
				}
				return t.handle;
			},
		} as unknown as TurnDriver;
		class ArmedSet extends Set<string> {
			armed = false;
			override has(): boolean {
				return this.armed;
			}
		}
		const handoff = new ArmedSet();
		const rt = new ToolRoundTrips(driver);
		const replay = replayDeps(ALL);
		const streamSimple = createStreamSimple({
			entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
			store: new SessionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-")), "sessions.json")),
			driver,
			roundTrips: rt,
			replay,
			pendingCompactionHandoff: handoff,
		});
		const run = (context: TranscriptContext) => streamSimple(model, context, { cwd: "/work" } as unknown as SimpleStreamOptions);

		const s1 = run(userContext("long task"));
		await new Promise((r) => setTimeout(r, 10));
		const { start, end } = loadPair("run_command.ok");
		turns[0]!.push(startOf("run_command.ok"), doneOf("run_command.ok"));
		void start;
		void end;
		const first = final(await drain(s1));
		const ids = toolCalls(first).map((c) => c.id);
		// Compaction's close("recycle") kills the turn, then rotates the conversation.
		active = null;
		turns[0]!.settle({ status: "ERROR", response: "", error: "ACP driver recycled mid-turn (compaction)", finished: true, aborted: false });
		rt.failAll("turn ended", { keepReplay: true }); // onTurnEnd: not aborted
		handoff.armed = true;
		for (const id of ids) replay.store.consume(id);

		const second = final(await drain(run(continuation(first, "long task", ids))));
		assert.equal(turns.length, 2, "a new agy turn was dispatched");
		assert.equal(second.stopReason, "stop");
		assert.equal((second.content[0] as { text: string }).text, "resumed after compaction");
		assert.match(prompts[1] ?? "", /compacted into a summary/);
	});
});
