// Issue #2 follow-up guards. The silent over-cap drop and the poisoned
// resume were stream-json signatures (that engine is gone); what still
// applies on ACP is that a failed turn keeps a valid binding and a terse
// but real OK turn settles as a normal reply.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverTurnRequest, TurnDriver, TurnOutcome } from "../src/driver-types.js";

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
	store: SessionStore;
	dir: string;
}

function harness(scripted: TurnOutcome[]): Harness {
	let call = 0;
	const seen: { opts?: DriverTurnRequest } = {};
	const driver: TurnDriver = {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			const outcome = scripted[Math.min(call, scripted.length - 1)];
			call += 1;
			return {
				id: "fake-turn",
				outcome: Promise.resolve(outcome),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as unknown as TurnDriver;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-issue2-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store,
		driver,
		roundTrips: new ToolRoundTrips(driver),
	});
	return { seen, streamSimple, store, dir };
}

interface Terminal {
	type: string;
	message?: string;
}

async function runTurn(h: Harness, prompt: string, systemPrompt?: string): Promise<Terminal> {
	const stream = h.streamSimple(
		model,
		contextWith(prompt, systemPrompt),
		{ cwd: h.dir } as unknown as SimpleStreamOptions,
	);
	let last: Terminal = { type: "none" };
	for await (const ev of stream) {
		if (ev.type === "done" || ev.type === "error") {
			// finalize() pushes the assistant message as `message` (done) or
			// `error` (error/aborted); both carry errorMessage the same way.
			const evt = ev as { message?: { errorMessage?: string }; error?: { errorMessage?: string } };
			last = { type: ev.type, message: (evt.error ?? evt.message)?.errorMessage };
		}
	}
	return last;
}

const OK_CONV = (conversationId: string): TurnOutcome => ({
	status: "OK",
	response: "ok",
	finished: true,
	aborted: false,
	conversationId,
});

test("a turn-timeout error keeps the binding (the conversation holds prior turns)", async () => {
	const timedOut: TurnOutcome = {
		status: "ERROR",
		response: "",
		error: "agy exceeded the 10m turn timeout",
		finished: true,
		aborted: false,
		conversationId: "conv-alive",
		promptAttempted: true,
		promptTerminal: false,
	};
	const h = harness([OK_CONV("conv-alive"), timedOut, OK_CONV("conv-next")]);
	try {
		const t1 = await runTurn(h, "turn one");
		assert.equal(t1.type, "done");
		const t2 = await runTurn(h, "turn two");
		assert.equal(t2.type, "error");
		// Turn 3 resumes the STILL-VALID binding.
		await runTurn(h, "turn three");
		assert.equal(h.seen.opts?.conversationId, "conv-alive");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a real terse OK turn still settles as a normal reply", async () => {
	const terse: TurnOutcome = {
		status: "OK",
		response: "done",
		finished: true,
		aborted: false,
		conversationId: "conv-terse",
	};
	const h = harness([terse]);
	try {
		const t = await runTurn(h, "hello");
		assert.equal(t.type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});
