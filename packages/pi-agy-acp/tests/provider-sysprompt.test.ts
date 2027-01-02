// Unit tests for buildFullPrompt (src/provider.ts).
//
// G10: pi's composed system prompt (operating instructions + AGENTS.md files)
// is prepended as a delimited block on the FIRST prompt of a fresh agy
// conversation. Pure function: no I/O. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	ACP_TOOL_NOTE,
	CODEMODE_DIRECT_NOTE,
	CODEMODE_NOTE,
	NATIVE_TOOLS_NOTE,
	SYSTEM_PROMPT_END,
	SYSTEM_PROMPT_PREAMBLE,
	TOOL_PRIORITY_NOTE,
	ToolRoundTrips,
	buildFullPrompt,
	createStreamSimple,
	excludedNativeToolsNote,
} from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverTurnRequest, TurnDriver } from "../src/driver-types.js";

const SYS = "You are pi. Follow AGENTS.md.";

test("fresh conversation: system prompt block is prepended", () => {
	const out = buildFullPrompt(SYS, "", "hello");
	assert.ok(out.startsWith(SYSTEM_PROMPT_PREAMBLE));
	assert.ok(out.includes(SYS));
	assert.ok(out.endsWith(`${SYSTEM_PROMPT_END}\n\n---\n\nhello`));
	// Delimiters wrap exactly one block.
	assert.equal(out.split(SYSTEM_PROMPT_PREAMBLE).length, 2);
	assert.equal(out.split(SYSTEM_PROMPT_END).length, 2);
});

test("no system prompt: plain passthrough (disabled, absent or empty)", () => {
	// The call site passes undefined when config.systemPrompt is off or the
	// conversation is already bound.
	assert.equal(buildFullPrompt(undefined, "", "hello"), "hello");
	assert.equal(buildFullPrompt("", "", "hello"), "hello");
});

test("tool priority note rides the system prompt gate, before END", () => {
	const out = buildFullPrompt(SYS, "", "hello");
	const iNote = out.indexOf(TOOL_PRIORITY_NOTE);
	assert.ok(iNote > out.indexOf(SYS), "note comes after the user's system prompt");
	assert.ok(iNote < out.indexOf(SYSTEM_PROMPT_END), "note stays inside the delimited block");
	// Same gate: no system prompt, no note.
	assert.equal(buildFullPrompt(undefined, "", "hello").includes(TOOL_PRIORITY_NOTE), false);
});

test("tool priority note routes subagent delegation through pi (issue #6)", () => {
	// Native tools are named so the model recognizes what to avoid.
	assert.match(TOOL_PRIORITY_NOTE, /invoke_subagent/);
	assert.match(TOOL_PRIORITY_NOTE, /manage_subagents/);
	// Conditional: a session with no pi delegation tool bridged must still
	// be allowed to use native spawns, or the model refuses legitimate work.
	assert.match(TOOL_PRIORITY_NOTE, /only if no pi delegation tool/i);
	// Native spawns run inside agy and are invisible to pi-side harnesses.
	assert.match(TOOL_PRIORITY_NOTE, /invisible to pi/i);
	// Ecosystem delegation tool names are listed verbatim so the model
	// recognizes them in its own tool list (pi-subagents' "subagent",
	// Claude Code-style "Agent").
	assert.match(TOOL_PRIORITY_NOTE, /for example subagent, Agent, agent_spawn/);
});

test("tool priority note makes image visibility and poll discipline explicit (2026-10-22 couch regression)", () => {
	// gemini-3.8-flash refused screenshots from priors and, after a STILL
	// RUNNING ack, never polled, so the pixels never arrived.
	assert.match(TOOL_PRIORITY_NOTE, /read tool returns image files as visible images/i);
	assert.match(TOOL_PRIORITY_NOTE, /never claim you cannot view images/i);
	assert.match(TOOL_PRIORITY_NOTE, /STILL RUNNING[^"]*?poll bridge_poll_result before (doing )?other work/i);
});

test("tool priority note forbids native background runs and timers", () => {
	// agy's background run_command and schedule timers rely on agy waking
	// itself after the reply ends. Nothing in pi waits for that: a
	// pi-subagents child exits as complete, and a self-wake in the main
	// session fails every bridge call with "no active antigravity turn".
	assert.doesNotMatch(TOOL_PRIORITY_NOTE, /background agents so you keep working/);
	assert.match(TOOL_PRIORITY_NOTE, /never let a native run_command go to the background/);
	assert.match(TOOL_PRIORITY_NOTE, /never use the native schedule tool/);
});

test("tool priority note caps native foreground waits under the idle cap", () => {
	// A foreground run_command emits no update frames; past pi's 5-minute
	// idle cap the turn and connection are killed. The note must bound
	// native waits instead of asking for full-command waits (issue #21).
	assert.match(TOOL_PRIORITY_NOTE, /WaitMsBeforeAsync at 0/);
	assert.match(TOOL_PRIORITY_NOTE, /under two minutes/);
});

test("ACP direct-builtin sessions append the stall-guard note; other shapes do not", () => {
	const out = buildFullPrompt(SYS, "", "hello", { acpToolsDirect: true });
	assert.ok(out.includes(ACP_TOOL_NOTE), "ACP note rides the prompt");
	// Inside the delimited block, after the shared note.
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_TOOL_NOTE);
	assert.ok(iAcp > iShared && iAcp < out.indexOf(SYSTEM_PROMPT_END));
	// Sessions without direct builtins keep the prompt without the note.
	assert.equal(buildFullPrompt(SYS, "", "hello").includes(ACP_TOOL_NOTE), false);
	assert.equal(buildFullPrompt(SYS, "", "hello", { acpToolsDirect: false }).includes(ACP_TOOL_NOTE), false);
});

test("ACP stall-guard note steers long commands to bridge bash", () => {
	// Observed live 2026-11-26: agy on ACP ran a 10-minute sleep with its
	// native execute tool; the silent command hit the 5-minute stall guard
	// and was killed with no result. The note must bound native waits.
	assert.match(ACP_TOOL_NOTE, /Pi Bridge bash tool/);
	assert.match(ACP_TOOL_NOTE, /five minutes/);
	assert.match(ACP_TOOL_NOTE, /killed/);
	assert.match(ACP_TOOL_NOTE, /STILL RUNNING|poll/);
});

test("codemode and ACP notes compose after the shared note", () => {
	const out = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true, acpToolsDirect: true });
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_TOOL_NOTE);
	const iCode = out.indexOf(CODEMODE_NOTE);
	assert.ok(iShared >= 0 && iAcp > iShared && iCode > iAcp);
});

test("ACP note gating probes bash activity, not just config (factory level)", async () => {
	type Probe = boolean | ((name: string) => boolean);
	const mkHarness = (probe: Probe): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: TurnDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({
						status: "OK",
						response: "ok",
						finished: true,
						aborted: false,
						conversationId: "conv-acp-note",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as TurnDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-note-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
			hasActiveTool:
				typeof probe === "function"
					? probe
					: (name: string) => probe || name !== "bash",
		});
		return { seen, streamSimple, dir };
	};
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_BRIDGE_BUILTINS: "1" }, async () => {
		const on = mkHarness(true);
		const off = mkHarness(false);
		const stale = mkHarness(() => {
			throw new Error("stale pi handle after /reload");
		});
		try {
			await runTurn(on, "hello", SYS);
			await runTurn(off, "hello", SYS);
			// A throwing probe is the stale-handle case (codemodeNote guards the
			// same throw); the note must fall back to riding, not kill the turn.
			await runTurn(stale, "hello", SYS);
			assert.ok(String(on.seen.opts?.prompt).includes(ACP_TOOL_NOTE), "bash active: note rides the inline ACP prompt");
			assert.equal(String(off.seen.opts?.prompt).includes(ACP_TOOL_NOTE), false, "bash inactive: the note must not advertise tools pi does not have");
			assert.ok(String(stale.seen.opts?.prompt).includes(ACP_TOOL_NOTE), "throwing probe: note rides via the true fallback and the turn completes");
			assert.ok(String(on.seen.opts?.prompt).includes(TOOL_PRIORITY_NOTE));
		} finally {
			fs.rmSync(on.dir, { recursive: true, force: true });
			fs.rmSync(off.dir, { recursive: true, force: true });
			fs.rmSync(stale.dir, { recursive: true, force: true });
		}
	});
});

test("order: system prompt block, then digest, then user prompt", () => {
	const out = buildFullPrompt(SYS, "[pi compaction summary]\nwe chose sqlite", "do it");
	const iSys = out.indexOf(SYS);
	const iDigest = out.indexOf("we chose sqlite");
	const iPrompt = out.indexOf("do it");
	assert.ok(iSys >= 0 && iDigest > iSys && iPrompt > iDigest);
});

test("digest without system prompt keeps digest preamble + prompt", () => {
	const out = buildFullPrompt(undefined, "digest-body", "hello");
	assert.ok(out.includes("\n\ndigest-body\n\n---\n\nhello"));
});

// --- G10 gating (fresh-vs-bound conversation) --------------------------------
// buildFullPrompt is pure; the DECISION lives in runTurnDriver
// (config.systemPrompt && !existing?.conversationId). On ACP the block rides
// inline in the first prompt of a fresh conversation. Drive the real
// streamSimple with a fake driver and assert on the actual request handed to
// driver.run.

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

function contextWith(prompt: string, systemPrompt?: string): TranscriptContext {
	return normalizeContext({
		systemPrompt,
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	});
}

interface Harness {
	seen: { opts?: DriverTurnRequest };
	streamSimple: ReturnType<typeof createStreamSimple>;
	dir: string;
}

type HarnessLogs = Array<{ event: string; data?: unknown; level?: string }>;

function gateHarness(logs: HarnessLogs = []): Harness {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver: TurnDriver = {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			return {
				id: "fake-turn",
				outcome: Promise.resolve({
					status: "OK",
					response: "ok",
					finished: true,
					aborted: false,
					conversationId: "conv-g10",
				}),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as unknown as TurnDriver;
	// One tmp dir = one stable session key (cwd-based) across both turns.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sysprompt-"));
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips: new ToolRoundTrips(driver),
		log: (event, data, level) => logs.push({ event, data, level }),
	});
	return { seen, streamSimple, dir };
}

async function runTurn(h: Harness, prompt: string, systemPrompt?: string): Promise<void> {
	const stream = h.streamSimple(
		model,
		contextWith(prompt, systemPrompt),
		{ cwd: h.dir } as unknown as SimpleStreamOptions,
	);
	for await (const ev of stream) void ev;
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(values)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

test("gate: fresh conversation carries the system prompt block inline (default nativeTools uses NATIVE_TOOLS_NOTE)", async () => {
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_BRIDGE_BUILTINS: undefined }, async () => {
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			const prompt = h.seen.opts?.prompt ?? "";
			assert.ok(prompt.startsWith(SYSTEM_PROMPT_PREAMBLE), "the block leads the first prompt");
			assert.ok(prompt.includes(SYS));
			assert.ok(prompt.includes(NATIVE_TOOLS_NOTE));
			assert.equal(prompt.includes(ACP_TOOL_NOTE), false);
			assert.ok(prompt.endsWith(`${SYSTEM_PROMPT_END}\n\n---\n\nhello`), "the user message follows the block");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("gate: bound conversation never re-sends the block", async () => {
	await withEnv({ AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			await runTurn(h, "turn two", SYS);
			// Turn 1 bound conv-g10 via the outcome; turn 2 must ride agy's own
			// history with the bare user message only.
			assert.equal(h.seen.opts?.conversationId, "conv-g10");
			assert.equal(h.seen.opts?.prompt, "turn two");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("gate: systemPrompt off suppresses the block", async () => {
	await withEnv({ AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			assert.equal(h.seen.opts?.prompt, "hello");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("codemode note rides the gate only when requested", () => {
	// Default: the plain note, no codemode redirection.
	const plain = buildFullPrompt(SYS, "", "hello");
	assert.equal(plain.includes("codemode configuration"), false);
	// Codemode configuration: the note redirects the file-tool instruction
	// into scripts, still inside the delimited block.
	const cm = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true });
	assert.ok(cm.includes("codemode configuration"), "the codemode note is present");
	assert.ok(cm.indexOf("codemode configuration") > cm.indexOf(TOOL_PRIORITY_NOTE), "it follows the tool priority note");
	assert.ok(cm.indexOf("codemode configuration") < cm.indexOf(SYSTEM_PROMPT_END), "it stays inside the delimited block");
	// No system prompt, no note either (same gate as the priority note).
	assert.equal(buildFullPrompt(undefined, "", "hello", { codemodeOnly: true }).includes("codemode configuration"), false);
});

test("nativeTools note is appended as fallback, and skipped when agy vendor context is already embedded", () => {
	const fallback = buildFullPrompt(SYS, "", "hello", { nativeTools: true });
	assert.ok(fallback.includes(NATIVE_TOOLS_NOTE));
	assert.equal(fallback.includes(TOOL_PRIORITY_NOTE), false);

	const withVendor = [
		SYS,
		"<addendum>",
		"<!-- vendor-model-context:start -->",
		"- You are running via `agy acp` inside Pi.",
		"<!-- vendor-model-context:end -->",
		"</addendum>",
	].join("\n");
	const deduped = buildFullPrompt(withVendor, "", "hello", { nativeTools: true });
	assert.equal(deduped.includes(NATIVE_TOOLS_NOTE), false);
	assert.ok(deduped.includes("running via `agy acp` inside Pi"));
});

test("codemodeDirect note rides buildFullPrompt in nativeTools and non-native modes, yields to codemodeOnly", () => {
	// Native fast path + direct codemode: both notes appear inside the block.
	const nativeDirect = buildFullPrompt(SYS, "", "hello", { nativeTools: true, codemodeDirect: true });
	assert.ok(nativeDirect.includes(NATIVE_TOOLS_NOTE));
	assert.ok(nativeDirect.includes(CODEMODE_DIRECT_NOTE));
	assert.equal(nativeDirect.includes(CODEMODE_NOTE), false);
	assert.ok(nativeDirect.indexOf(CODEMODE_DIRECT_NOTE) > nativeDirect.indexOf(NATIVE_TOOLS_NOTE));
	assert.ok(nativeDirect.indexOf(CODEMODE_DIRECT_NOTE) < nativeDirect.indexOf(SYSTEM_PROMPT_END));

	// Vendor context suppresses NATIVE_TOOLS_NOTE, but CODEMODE_DIRECT_NOTE still rides.
	const withVendor = [
		SYS,
		"<!-- vendor-model-context:start -->",
		"- You are running via `agy acp` inside Pi.",
		"<!-- vendor-model-context:end -->",
	].join("\n");
	const vendorDirect = buildFullPrompt(withVendor, "", "hello", { nativeTools: true, codemodeDirect: true });
	assert.equal(vendorDirect.includes(NATIVE_TOOLS_NOTE), false);
	assert.ok(vendorDirect.includes(CODEMODE_DIRECT_NOTE));

	// bridgeBuiltins / ACP direct path + direct codemode: rides after ACP_TOOL_NOTE.
	const acpDirect = buildFullPrompt(SYS, "", "hello", { acpToolsDirect: true, codemodeDirect: true });
	assert.ok(acpDirect.includes(TOOL_PRIORITY_NOTE));
	assert.ok(acpDirect.includes(ACP_TOOL_NOTE));
	assert.ok(acpDirect.includes(CODEMODE_DIRECT_NOTE));

	// codemodeOnly wins over codemodeDirect (bridgeTools="codemode" keeps its own note only).
	const cmOnly = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true, codemodeDirect: true, nativeTools: true });
	assert.ok(cmOnly.includes(CODEMODE_NOTE));
	assert.equal(cmOnly.includes(CODEMODE_DIRECT_NOTE), false);
	assert.equal(cmOnly.includes(NATIVE_TOOLS_NOTE), false);

	// No system prompt -> no note.
	assert.equal(buildFullPrompt(undefined, "", "hello", { nativeTools: true, codemodeDirect: true }).includes(CODEMODE_DIRECT_NOTE), false);
});

test("runtime notes show exact bridge_tool_info / bridge_call_tool call shapes and note direct codemode", () => {
	assert.ok(NATIVE_TOOLS_NOTE.includes('bridge_tool_info({ names: ["tool_name"] })'));
	assert.ok(NATIVE_TOOLS_NOTE.includes('bridge_call_tool({ name: "tool_name", arguments_json: "{...}" })'));
	assert.match(NATIVE_TOOLS_NOTE, /codemode.*direct top-level pi-bridge tool/i);

	assert.ok(TOOL_PRIORITY_NOTE.includes('bridge_tool_info({ names: ["tool_name"] })'));
	assert.ok(TOOL_PRIORITY_NOTE.includes('bridge_call_tool({ name: "tool_name", arguments_json: "{...}" })'));
	assert.match(TOOL_PRIORITY_NOTE, /codemode.*direct top-level pi-bridge tool/i);
});

test("factory gating: bridgeTools=all emits CODEMODE_DIRECT_NOTE iff codemode is active; bridgeTools=codemode keeps CODEMODE_NOTE", async () => {
	const mkHarness = (hasActiveTool?: (name: string) => boolean): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: TurnDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({
						status: "OK",
						response: "ok",
						finished: true,
						aborted: false,
						conversationId: "conv-cm-note",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as TurnDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-note-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
			hasActiveTool,
		});
		return { seen, streamSimple, dir };
	};

	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_BRIDGE_TOOLS: "all", AGY_BRIDGE_BUILTINS: undefined }, async () => {
		const active = mkHarness((name) => name === "codemode");
		const inactive = mkHarness(() => false);
		const noProbe = mkHarness(undefined);
		const stale = mkHarness(() => {
			throw new Error("stale pi handle");
		});
		try {
			await runTurn(active, "hello", SYS);
			await runTurn(inactive, "hello", SYS);
			await runTurn(noProbe, "hello", SYS);
			await runTurn(stale, "hello", SYS);

			const activePrompt = String(active.seen.opts?.prompt);
			assert.ok(activePrompt.includes(NATIVE_TOOLS_NOTE), "all mode keeps NATIVE_TOOLS_NOTE");
			assert.ok(activePrompt.includes(CODEMODE_DIRECT_NOTE), "all mode + active codemode appends CODEMODE_DIRECT_NOTE");
			assert.equal(activePrompt.includes(CODEMODE_NOTE), false, "all mode never emits codemodeOnly note");

			assert.equal(String(inactive.seen.opts?.prompt).includes(CODEMODE_DIRECT_NOTE), false, "inactive codemode: no CODEMODE_DIRECT_NOTE");
			assert.equal(String(noProbe.seen.opts?.prompt).includes(CODEMODE_DIRECT_NOTE), false, "no probe in all mode: conservative off");
			assert.equal(String(stale.seen.opts?.prompt).includes(CODEMODE_DIRECT_NOTE), false, "throwing probe in all mode: conservative off, turn succeeds");
		} finally {
			fs.rmSync(active.dir, { recursive: true, force: true });
			fs.rmSync(inactive.dir, { recursive: true, force: true });
			fs.rmSync(noProbe.dir, { recursive: true, force: true });
			fs.rmSync(stale.dir, { recursive: true, force: true });
		}
	});

	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_BRIDGE_TOOLS: "codemode", AGY_BRIDGE_BUILTINS: undefined }, async () => {
		const active = mkHarness((name) => name === "codemode");
		const inactive = mkHarness(() => false);
		try {
			await runTurn(active, "hello", SYS);
			await runTurn(inactive, "hello", SYS);

			const activePrompt = String(active.seen.opts?.prompt);
			assert.ok(activePrompt.includes(CODEMODE_NOTE), "codemode mode keeps CODEMODE_NOTE");
			assert.equal(activePrompt.includes(CODEMODE_DIRECT_NOTE), false, "codemode mode does not emit CODEMODE_DIRECT_NOTE");
			assert.equal(activePrompt.includes(NATIVE_TOOLS_NOTE), false, "codemode mode does not emit NATIVE_TOOLS_NOTE");

			assert.equal(String(inactive.seen.opts?.prompt).includes(CODEMODE_NOTE), false, "codemode mode with inactive codemode suppresses CODEMODE_NOTE");
		} finally {
			fs.rmSync(active.dir, { recursive: true, force: true });
			fs.rmSync(inactive.dir, { recursive: true, force: true });
		}
	});
});

test("excluded edit/write tools append explicit runtime notice even when vendor-model-context is present", async () => {
	const withVendor = [
		SYS,
		"<addendum>",
		"<!-- vendor-model-context:start -->",
		"- You are running via `agy acp` inside Pi. Use read_file, edit_file, write_file, run_command.",
		"<!-- vendor-model-context:end -->",
		"</addendum>",
	].join("\n");

	// Normal session: no exclusion notice.
	const normal = buildFullPrompt(withVendor, "", "hello", { nativeTools: true });
	assert.equal(normal.includes("Write tools disabled"), false);
	assert.equal(normal.includes("Edit tools disabled"), false);

	// Read-only / Lead session: notice overrides static vendor-model-context.
	const readOnly = buildFullPrompt(withVendor, "", "hello", {
		nativeTools: true,
		excludeNativeEdit: true,
		excludeNativeWrite: true,
	});
	assert.ok(readOnly.includes(excludedNativeToolsNote(true, true)));
	assert.match(readOnly, /edit_file.*write_file.*blocked by hook/);
	assert.match(readOnly, /Use read_file and run_command/);

	// Factory-level check: hasActiveTool excluding edit & write emits the notice.
	const mkHarness = (active: string[]): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: TurnDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({
						status: "OK",
						response: "ok",
						finished: true,
						aborted: false,
						conversationId: "conv-ro-note",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as TurnDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ro-note-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
			hasActiveTool: (name) => active.includes(name),
		});
		return { seen, streamSimple, dir };
	};

	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_BRIDGE_TOOLS: "all", AGY_BRIDGE_BUILTINS: undefined }, async () => {
		const full = mkHarness(["read", "bash", "edit", "write"]);
		const lead = mkHarness(["read", "bash"]);
		try {
			await runTurn(full, "hello", withVendor);
			await runTurn(lead, "hello", withVendor);
			assert.equal(String(full.seen.opts?.prompt).includes("Write tools disabled"), false);
			assert.ok(String(lead.seen.opts?.prompt).includes(excludedNativeToolsNote(true, true)));
		} finally {
			fs.rmSync(full.dir, { recursive: true, force: true });
			fs.rmSync(lead.dir, { recursive: true, force: true });
		}
	});
});
