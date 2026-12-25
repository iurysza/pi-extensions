// Requests that need the caller's own tools fail before they reach agy; normal
// Pi turns never do.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "vitest";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple, _resetCallerScopedWarnedForTesting } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import { warnToastText } from "../src/warn-toast.js";

const model = {
	id: "gemini-flash", name: "Gemini", api: "agy-bridge" as Api, provider: "agy", baseUrl: "agy-bridge://antigravity",
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 65_536,
} as Model<Api>;

const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } }) as any;

function harness(probes: { hasActiveTool?: (name: string) => boolean; isRegisteredTool?: (name: string) => boolean } = {}) {
	const runs: unknown[] = [];
	const logs: Array<{ event: string; data: any; level?: string }> = [];
	const driver = {
		run: async (request: unknown) => {
			runs.push(request);
			return {
				id: "t",
				outcome: Promise.resolve({ status: "OK", response: "ok", finished: true, aborted: false, conversationId: "c" }),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as any;
	const streamSimple = createStreamSimple({
		entries: [],
		store: new SessionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-caller-")), "sessions.json")),
		driver,
		roundTrips: new ToolRoundTrips(driver),
		log: (event, data, level) => logs.push({ event, data, level }),
		...probes,
	});
	const ask = (tools: string[], options?: object) =>
		streamSimple(model, normalizeContext({ systemPrompt: "s", messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: tools.map(tool) }), options as any).result();
	return { runs, logs, ask };
}

beforeEach(() => _resetCallerScopedWarnedForTesting());

test("a forced tool call fails before agy starts", async () => {
	const h = harness();
	const result = await h.ask(["follow_up_suggestions"], { toolChoice: "required" });
	assert.equal(result.stopReason, "error");
	assert.equal(
		result.errorMessage,
		"Antigravity models cannot run caller-scoped tools (follow_up_suggestions). Pick a model with native tool calling (for example claude-code/claude-haiku-5-5) in settings.json.",
	);
	assert.equal(h.runs.length, 0);
});

test("tools that Pi does not know fail, with one warning per tool set", async () => {
	const h = harness({ hasActiveTool: (name) => name === "read" });
	assert.equal((await h.ask(["follow_up_suggestions"])).stopReason, "error");
	assert.equal((await h.ask(["follow_up_suggestions"])).stopReason, "error");
	assert.equal(h.runs.length, 0);
	const errors = h.logs.filter((l) => l.event === "turn-error");
	assert.deepEqual(errors.map((l) => [l.data.reason, l.level]), [
		["caller-scoped-tools-unsupported", "warn"],
		["caller-scoped-tools-unsupported", "debug"],
	]);
	assert.match(warnToastText("turn-error", errors[0].data) ?? "", /cannot run caller-scoped tools \(follow_up_suggestions\)/);
});

test("normal turns reach agy", async () => {
	const cases: Array<[string, ReturnType<typeof harness>, string[]]> = [
		["registered tools", harness({ hasActiveTool: () => true }), ["read", "bash"]],
		["one registered tool among unknown ones", harness({ hasActiveTool: (n) => n === "read" }), ["read", "other"]],
		["every tool hidden from the bridge", harness({ hasActiveTool: () => false, isRegisteredTool: () => true }), ["read"]],
		["no tools", harness({ hasActiveTool: () => false }), []],
		["no probe", harness(), ["read"]],
		["stale probe", harness({ hasActiveTool: () => { throw new Error("stale"); } }), ["read"]],
	];
	for (const [label, h, tools] of cases) {
		const result = await h.ask(tools);
		assert.equal(h.runs.length, 1, label);
		assert.equal(result.stopReason, "stop", label);
	}
});
