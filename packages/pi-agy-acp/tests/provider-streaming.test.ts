// Provider effort-mapping tests. Drives createStreamSimple with an injected
// fake driver (no agy spawn, no network) and asserts how the provider
// translates pi's options.reasoning into the agy --effort tier: forwarded
// for effort-driven bases, clamped to the base's supported tiers, omitted
// for fixed-thinking models. toAgyEffort itself is pinned in models.test.ts.
//
// The legacy provider event-mapping tests (close-on-switch, tool labels,
// empty turn) died with the legacy-sqlite engine.
//
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, afterAll } from "vitest";
import {
	createAssistantMessageEventStream,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ACP_DIGEST_MAX_CHARS, ACP_MAX_PROMPT_BYTES, ToolRoundTrips, consumeActivity, createStreamSimple, sessionKey, type NativeDisplayEvent } from "../src/provider.js";
import { TurnDiffContext } from "../src/diff-render.js";
import { SessionStore } from "../src/sessions.js";
import type { TurnDriver, DriverTurnRequest } from "../src/driver-types.js";

// The provider reads the bridge config through loadConfig(), whose default
// path follows pi's agent dir (PI_CODING_AGENT_DIR). A user's live bridge
// config (say, turnTimeoutMin) would leak into these asserts, so the whole
// file runs against a throwaway agent dir: no config file means pure
// defaults plus the env vars each test sets.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-provider-home-"));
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
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function contextWith(prompt: string): TranscriptContext {
	return normalizeContext({
		systemPrompt: undefined,
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	});
}

function tmpStorePath(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-prov-")), "sessions.json");
}

/** A fake driver that records the run() opts so a test can assert how the
 *  provider translated pi's options into agy turn opts. The handle emits no
 *  activities and settles OK. A conversationId makes the OK settle bind the
 *  session record (production outcomes carry it), enabling multi-turn tests
 *  through one store. */
function capturingDriver(seen: { opts?: DriverTurnRequest }, conversationId?: string): TurnDriver {
	return {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			return {
				id: "fake-turn",
				outcome: Promise.resolve({
					status: "OK",
					response: "ok",
					finished: true,
					aborted: false,
					...(conversationId ? { conversationId } : {}),
				}),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as unknown as TurnDriver;
}

/** Run one scripted turn through streamSimple; returns the captured turn
 *  request the provider handed to the driver. */
async function captureTurn(
	entry: { full: string; id: string; efforts?: ("low" | "medium" | "high")[] },
	reasoning: string | undefined,
): Promise<DriverTurnRequest | undefined> {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver = capturingDriver(seen);
	const streamSimple = createStreamSimple({
		entries: [entry],
		store: new SessionStore(tmpStorePath()),
		driver,
		roundTrips: new ToolRoundTrips(driver),
	});
	const stream = streamSimple(
		{ ...model, id: entry.id },
		contextWith("ignored by fake"),
		{ cwd: process.cwd(), reasoning } as unknown as SimpleStreamOptions,
	);
	for await (const ev of stream) void ev;
	return seen.opts;
}

test("streamSimple forwards image blocks from the user message to the driver", async () => {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver = capturingDriver(seen);
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] }],
		store: new SessionStore(tmpStorePath()),
		driver,
		roundTrips: new ToolRoundTrips(driver),
	});
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [
			{
				role: "user",
				timestamp: Date.now(),
				content: [
					{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					{ type: "text", text: "What is this?" },
				],
			},
		],
	});
	const stream = streamSimple(
		{ ...model, id: "gemini-flash" },
		context,
		{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
	);
	for await (const ev of stream) void ev;
	// Text rides as the prompt; images ride separately and the ACP driver
	// forwards them as typed content blocks (no staged-file note).
	assert.equal(seen.opts?.prompt, "What is this?");
	assert.deepEqual(seen.opts?.images, [{ data: "aGVsbG8=", mimeType: "image/png" }]);
});

test("streamSimple forwards the config turn caps to the driver", async () => {
	const prevTurn = process.env.AGY_TURN_TIMEOUT_MIN;
	const prevIdle = process.env.AGY_INACTIVITY_TIMEOUT_MIN;
	try {
		process.env.AGY_TURN_TIMEOUT_MIN = "45";
		process.env.AGY_INACTIVITY_TIMEOUT_MIN = "5";
		const entry = { full: "gemini-3.6-flash", id: "gemini-flash" };
		const opts = await captureTurn(entry, undefined);
		assert.equal(opts?.timeoutMin, 45);
		assert.equal(opts?.inactivityMin, 5);
		// 0 = disable: the value must reach the driver verbatim, not fall back
		// to the driver-side default of 10.
		process.env.AGY_TURN_TIMEOUT_MIN = "0";
		const disabled = await captureTurn(entry, undefined);
		assert.equal(disabled?.timeoutMin, 0);
		// Unset: the TTY-aware default resolves (vitest stdio is piped: 20).
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		const fallback = await captureTurn(entry, undefined);
		assert.equal(fallback?.timeoutMin, 20);
		assert.equal(fallback?.inactivityMin, 5);
	} finally {
		if (prevTurn === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prevTurn;
		if (prevIdle === undefined) delete process.env.AGY_INACTIVITY_TIMEOUT_MIN;
		else process.env.AGY_INACTIVITY_TIMEOUT_MIN = prevIdle;
	}
});

/** Context with a prior foreign-provider assistant turn, so the G1 digest
 *  has real content to deliver (buildContextDigest skips the current prompt). */
function digestContext(): TranscriptContext {
	return normalizeContext({
		systemPrompt: undefined,
		messages: [
			{ role: "user", content: "earlier", timestamp: Date.now() },
			{
				role: "assistant",
				provider: "claude",
				content: [{ type: "text", text: "claude says hi" }],
				timestamp: Date.now(),
				model: "claude-sonnet-4-6",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				api: "anthropic-messages",
			},
			{ role: "user", content: "current", timestamp: Date.now() },
		],
	});
}

test("streamSimple: the digest ships as a contextBlock, not inline", async () => {
	process.env.AGY_DIGEST = "1";
	try {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver = capturingDriver(seen);
		const streamSimple = createStreamSimple({
			entries: [{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] }],
			store: new SessionStore(tmpStorePath()),
			driver,
			roundTrips: new ToolRoundTrips(driver),
		});
		const stream = streamSimple(
			{ ...model, id: "gemini-flash" },
			digestContext(),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		for await (const ev of stream) void ev;
		// Digest rides as the embeddedContext resource block...
		assert.ok(seen.opts?.contextBlock, "contextBlock present");
		assert.equal(seen.opts.contextBlock.uri, "urn:pi-bridge:context-digest/3");
		// The digest block carries the framing preamble INTO the resource: an
		// unlabeled blob of other-agent turns is a mild injection surface.
		assert.ok(seen.opts.contextBlock.text.includes("context from the broader pi session"));
		assert.ok(seen.opts.contextBlock.text.includes("claude says hi"));
		// ...and stays out of the prompt text (no inline preamble).
		assert.equal(seen.opts.prompt, "current");
	} finally {
		delete process.env.AGY_DIGEST;
	}
});

test("streamSimple: the digest block is capped at ACP_DIGEST_MAX_CHARS, newest kept", async () => {
	// 64k cap keeps full 30-45 KB compaction summaries intact while staying
	// well under agy 1.6.6's 180k combined prompt+context budget. 80 foreign
	// turns of ~1000 chars overflow it.
	process.env.AGY_DIGEST = "1";
	try {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver = capturingDriver(seen);
		const streamSimple = createStreamSimple({
			entries: [{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] }],
			store: new SessionStore(tmpStorePath()),
			driver,
			roundTrips: new ToolRoundTrips(driver),
		});
		const msgs: unknown[] = [];
		for (let i = 0; i < 80; i++) {
			msgs.push({
				role: "assistant",
				provider: "claude",
				content: [{ type: "text", text: `turn-${i}-` + "z".repeat(1000) }],
				timestamp: Date.now(),
				model: "claude-sonnet-4-6",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				api: "anthropic-messages",
			});
		}
		msgs.push({ role: "user", content: "current", timestamp: Date.now() });
		const stream = streamSimple(
			{ ...model, id: "gemini-flash" },
			normalizeContext({ systemPrompt: undefined, messages: msgs } as never),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		for await (const ev of stream) void ev;
		const text = seen.opts?.contextBlock?.text ?? "";
		const body = text.slice(text.indexOf("[truncated]"));
		assert.ok(text.includes("[truncated]"), "the over-cap digest marks its cut");
		assert.ok(body.length <= ACP_DIGEST_MAX_CHARS, `digest body ${body.length} exceeds the ${ACP_DIGEST_MAX_CHARS} cap`);
		assert.ok(body.length > ACP_DIGEST_MAX_CHARS - 4000, `digest body ${body.length} is far under the ${ACP_DIGEST_MAX_CHARS} cap`);
		assert.ok(text.includes("turn-79-"), "the newest turn survives");
		assert.ok(!text.includes("turn-0-"), "the oldest turn is cut first");
	} finally {
		delete process.env.AGY_DIGEST;
	}
});

test("streamSimple: fails loudly before dispatch when ephemeral compaction prompt exceeds ACP_MAX_PROMPT_BYTES", async () => {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver = capturingDriver(seen);
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] }],
		store: new SessionStore(tmpStorePath()),
		driver,
		roundTrips: new ToolRoundTrips(driver),
	});
	const huge = `<conversation>\n${"x".repeat(ACP_MAX_PROMPT_BYTES + 10_000)}\n</conversation>`;
	const stream = streamSimple(
		{ ...model, id: "gemini-flash" },
		normalizeContext({ systemPrompt: "You summarise conversations.", messages: [{ role: "user", content: huge, timestamp: Date.now() }] } as never),
		{ cwd: process.cwd(), cacheRetention: "none" } as unknown as SimpleStreamOptions,
	);
	const result = await stream.result();
	assert.equal(seen.opts, undefined, "oversized prompt must never be sent to agy acp");
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /lossless text budget|180000|189 KB/i);
});

// Fixed timestamps for the multi-turn handoff tests: the boundary
// fingerprint is role+timestamp, so turn 2 must control them exactly.
const T0 = 1_700_000_000_000;

function msgContext(msgs: unknown[]): TranscriptContext {
	return normalizeContext({ systemPrompt: undefined, messages: msgs } as never);
}

function antigravityAsst(text: string, timestamp: number): unknown {
	return {
		role: "assistant",
		provider: "agy",
		content: [{ type: "text", text }],
		timestamp,
		model: "gemini-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		api: "anthropic-messages",
	};
}

/** One streamSimple wired on a capturing driver. Optional conversationId
 *  binds session records across turns. */
function defaultEngineStreamSimple(store: SessionStore, seen: { opts?: DriverTurnRequest }, conversationId?: string) {
	const driver = capturingDriver(seen, conversationId);
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] }],
		store,
		driver,
		roundTrips: new ToolRoundTrips(driver),
	});
	return (ctx: TranscriptContext) =>
		streamSimple({ ...model, id: "gemini-flash" }, ctx, { cwd: process.cwd() } as unknown as SimpleStreamOptions);
}

async function drain(stream: ReturnType<ReturnType<typeof createStreamSimple>>): Promise<void> {
	for await (const ev of stream) void ev;
}

test("streamSimple: default config ships the digest to a fresh conversation (model-switch handoff)", async () => {
	// The reported bug: pi hands a bridge model a transcript agy was never
	// spawned for, and with the digest off by default the fresh conversation
	// received only the latest prompt ("ok, ready for the task").
	const seen: { opts?: DriverTurnRequest } = {};
	const turn = defaultEngineStreamSimple(new SessionStore(tmpStorePath()), seen);
	await drain(turn(digestContext()));
	assert.ok(seen.opts?.contextBlock, "handoff digest must ride the contextBlock with default config");
	assert.match(seen.opts.contextBlock.text, /claude says hi/);
	assert.equal(seen.opts.prompt, "current");
});

test("streamSimple: a transcript mutated under the watermark resets the digest to the full delta", async () => {
	// /tree and /fork rewrite history below the stored count; the stale
	// boundary fingerprint must fall back to the full delta (the branched
	// user message ships; the own antigravity turn stays skipped) instead of
	// a silently wrong window.
	const seen: { opts?: DriverTurnRequest } = {};
	const store = new SessionStore(tmpStorePath());
	const turn = defaultEngineStreamSimple(store, seen, "conv-fp");
	await drain(turn(msgContext([{ role: "user", content: "hello", timestamp: T0 }])));
	assert.ok(seen.opts, "turn 1 ran");
	await drain(
		turn(
			msgContext([
				{ role: "user", content: "branched", timestamp: T0 + 5 },
				antigravityAsst("own answer", T0 + 6),
				{ role: "user", content: "current", timestamp: T0 + 7 },
			]),
		),
	);
	assert.match(seen.opts?.contextBlock?.text ?? "", /branched/);
});

test("streamSimple: pure-agy steady state ships no digest (prompt cache stays intact)", async () => {
	// Turn 2 appends only agy's own answer and the new prompt: an empty delta
	// must produce no digest block and a byte-identical prompt. AGY_DIGEST=1
	// isolates this gate contract from the default flip.
	process.env.AGY_DIGEST = "1";
	try {
		const seen: { opts?: DriverTurnRequest } = {};
		const store = new SessionStore(tmpStorePath());
		const turn = defaultEngineStreamSimple(store, seen, "conv-steady");
		await drain(turn(msgContext([{ role: "user", content: "hello", timestamp: T0 }])));
		assert.ok(seen.opts, "turn 1 ran");
		await drain(
			turn(
				msgContext([
					{ role: "user", content: "hello", timestamp: T0 },
					antigravityAsst("own answer", T0 + 1),
					{ role: "user", content: "current", timestamp: T0 + 2 },
				]),
			),
		);
		assert.equal(seen.opts?.contextBlock, undefined);
		assert.equal(seen.opts?.prompt, "current");
	} finally {
		delete process.env.AGY_DIGEST;
	}
});

test("streamSimple forwards options.reasoning as effort for an effort-driven base", async () => {
	const opts = await captureTurn(
		{ full: "gemini-3.6-flash", id: "gemini-flash", efforts: ["low", "medium", "high"] },
		"high",
	);
	assert.equal(opts?.model, "gemini-3.6-flash");
	assert.equal(opts?.effort, "high");
});

test("streamSimple clamps an unsupported tier to the base's nearest effort", async () => {
	const opts = await captureTurn(
		{ full: "gemini-3.1-pro", id: "pro", efforts: ["low", "high"] },
		// medium is not valid for Pro (hidden in the toggle); provider clamps to high.
		"medium",
	);
	assert.equal(opts?.model, "gemini-3.1-pro");
	assert.equal(opts?.effort, "high");
});

test("streamSimple omits effort for a fixed (non-effort) model", async () => {
	const opts = await captureTurn({ full: "claude-sonnet-4-6", id: "claude-sonnet" }, "high");
	assert.equal(opts?.model, "claude-sonnet-4-6");
	assert.equal(opts?.effort, undefined);
});

test("Gate C: consumeActivity never parks a native ACP tool step", () => {
	const stream = createAssistantMessageEventStream();
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "agy-bridge" as Api,
		provider: "agy",
		model: "gemini-flash",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const blocks = { partial, textIdx: null, thinkingIdx: null, started: false };
	const diffCtx = new TurnDiffContext({ toplevel: () => null, showHead: () => null });
	const driver = capturingDriver({});
	const roundTrips = new ToolRoundTrips(driver);

	const res = consumeActivity(
		stream,
		blocks,
		{ type: "tool_done", name: "view_file", args: { path: "/test.ts" } },
		diffCtx,
		process.cwd(),
		{ roundTrips },
	);
	assert.equal(res, "continue");
	assert.equal(partial.stopReason, "stop");
	assert.ok(partial.content.some((b) => b.type === "thinking" && b.thinking.includes("[agy tool: view_file]")));
});

test("ACP native events carry read paths and search queries (#32)", () => {
	const makeBlocks = () => {
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "agy-bridge" as Api,
			provider: "agy",
			model: "gemini-flash",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		return { partial, textIdx: null, thinkingIdx: null, started: false };
	};
	const events: NativeDisplayEvent[] = [];
	const run = (activity: Parameters<typeof consumeActivity>[2]) => {
		const diffCtx = new TurnDiffContext({ toplevel: () => null, showHead: () => null });
		consumeActivity(createAssistantMessageEventStream(), makeBlocks(), activity, diffCtx, process.cwd(), {
			onNativeEvent: (e) => events.push(e),
		});
	};
	run({ type: "tool_done", name: "read_file", args: { path: "/w/src/a.ts" }, output: "file body" });
	run({ type: "tool_done", name: "grep_search", args: { pattern: "compaction", search_path: "/w" }, output: "matches" });
	run({ type: "tool_done", name: "run_command", args: { command: "ls" }, output: "files" });
	run({ type: "tool_done", name: "list_dir", args: { DirectoryPath: "/w/src" }, output: "files" });
	run({ type: "tool_done", name: "read_file", args: { AbsolutePath: "src/rel.ts" }, output: "body" });
	run({ type: "tool_done", name: "edit_file", args: { file_path: "/w/e.ts" }, diff: { path: "/w/e.ts", oldText: "a", newText: "b" } });

	assert.equal(events.length, 6);
	assert.equal(events[0].path, "/w/src/a.ts");
	assert.equal(events[1].query, "compaction");
	assert.equal(events[1].path, undefined);
	assert.equal(events[2].command, "ls");
	assert.equal(events[2].path, undefined);
	assert.equal(events[2].query, undefined);
	// Directory listings and searches are not file reads (#32): no path.
	assert.equal(events[3].path, undefined);
	assert.equal(events[3].query, undefined);
	// Relative read paths resolve against cwd like edits, so the same file
	// cannot appear in both compaction lists.
	assert.equal(events[4].path, path.resolve(process.cwd(), "src/rel.ts"));
	// Server-provided diffs win over arg inference.
	assert.equal(events[5].path, "/w/e.ts");
	assert.equal(events[5].query, undefined);
});

test("streamSimple: legacy records without a boundary fingerprint keep their watermark", () => {
	return (async () => {
		// Records written before the digest fix carry lastMessageCount but no
		// digestBoundary. Trusting the count avoids a one-time full-delta dump
		// of history agy already holds; the settle below populates the new
		// fields.
		const seen: { opts?: DriverTurnRequest } = {};
		const store = new SessionStore(tmpStorePath());
		store.set(sessionKey(undefined, process.cwd()), {
			conversationId: "conv-legacy",
			lastStepIdx: -1,
			lastMessageCount: 2,
		});
		const turn = defaultEngineStreamSimple(store, seen, "conv-legacy");
		await drain(
			turn(
				msgContext([
					{ role: "user", content: "covered1", timestamp: T0 },
					antigravityAsst("own answer", T0 + 1),
					{ role: "user", content: "current", timestamp: T0 + 2 },
				]),
			),
		);
		assert.equal(seen.opts?.contextBlock, undefined, "watermark-covered legacy record must ship no digest");
		const rec = store.get(sessionKey(undefined, process.cwd()));
		assert.ok(rec?.digestBoundary, "settle must populate the fingerprint");
	})();
});
