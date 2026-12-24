// Unit tests for ACP model parsing, Pi model mapping, thinking level clamping,
// and mid-session configOption switch planning (src/models.ts).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
	defaultLimitsForModel,
	inputModalitiesFor,
	modelDisplayName,
	MODELS_OUTPUT_CAP_BYTES,
	parseAcpCatalog,
	parseSessionConfigState,
	planConfigOptionSwitches,
	spawnAgyRaw,
	thinkingLevelMapFor,
	toAgyEffort,
	toPiModel,
	toProviderModelConfig,
	type AgyEffort,
} from "../src/models.js";
import {
	AGY_1_5_21_INITIALIZE_RESULT,
	AGY_1_5_21_SESSION_NEW_RESULT,
	AGY_1_5_21_SWITCH_TO_ORCHESTRATOR_CONFIG_OPTIONS,
	AGY_1_5_21_SWITCH_TO_SONNET_CONFIG_OPTIONS,
} from "./fixtures/agy-1.5.21-acp.js";

test("parseAcpCatalog parses real agy 1.5.21 initialize + session/new fixtures", () => {
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);

	assert.equal(parsed.agentVersion, "1.5.21");
	assert.deepEqual(parsed.promptCapabilities, {
		image: true,
		audio: false,
		embeddedContext: true,
	});
	assert.equal(parsed.currentModel, "gemini-4-neon");
	assert.equal(parsed.currentThoughtLevel, "high");
	assert.equal(parsed.entries.length, 8);

	const byId = new Map(parsed.entries.map((e) => [e.id, e]));

	// Gemini 4 Neon & Hydrogen support 4 effort tiers including xhigh.
	assert.deepEqual(byId.get("gemini-4-neon"), {
		full: "gemini-4-neon",
		id: "gemini-4-neon",
		displayName: "Gemini 4 Neon",
		efforts: ["low", "medium", "high", "xhigh"],
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
	assert.deepEqual(byId.get("gemini-4-hydrogen")?.efforts, ["low", "medium", "high", "xhigh"]);

	// Gemini 4 Carbon and Claude 5.5 support low/medium/high (no xhigh).
	assert.deepEqual(byId.get("gemini-4-carbon")?.efforts, ["low", "medium", "high"]);
	assert.deepEqual(byId.get("claude-opus-5-5"), {
		full: "claude-opus-5-5",
		id: "claude-opus-5-5",
		displayName: "Claude Opus 5.5",
		efforts: ["low", "medium", "high"],
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
	assert.deepEqual(byId.get("claude-sonnet-5-5")?.efforts, ["low", "medium", "high"]);

	// Orchestrator models stay visible with no thinking toggle.
	assert.equal(byId.get("gemini-pro-orchestrator-neon")?.displayName, "Orchestrator (Neon)");
	assert.equal(byId.get("gemini-pro-orchestrator-neon")?.efforts, undefined);
	assert.equal(byId.get("gemini-pro-orchestrator")?.displayName, "Orchestrator (Carbon)");
	assert.equal(byId.get("gemini-pro-orchestrator")?.efforts, undefined);
	assert.equal(byId.get("gemini-pro-orchestrator-argon")?.displayName, "Orchestrator (Argon)");
	assert.equal(byId.get("gemini-pro-orchestrator-argon")?.efforts, undefined);
});

test("parseAcpCatalog works when availableModels is omitted (uses active thought_level) or grouped options are used", () => {
	const parsed = parseAcpCatalog(
		{ agentCapabilities: { promptCapabilities: { image: false } } },
		{
			sessionId: "s1",
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-neon",
					options: [
						{
							group: "Gemini",
							options: [
								{ value: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 2_000_000, maxOutputTokens: 131_072 },
							],
						},
						{
							group: "Claude",
							options: [{ value: "claude-sonnet-5-5" }],
						},
					],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "medium",
					options: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					],
				},
			],
		},
	);

	assert.equal(parsed.promptCapabilities.image, false);
	assert.equal(parsed.entries.length, 2);
	assert.equal(parsed.entries[0]?.contextWindow, 2_000_000);
	assert.equal(parsed.entries[0]?.maxTokens, 131_072);
	assert.deepEqual(parsed.entries[0]?.efforts, ["low", "medium", "high"]);
	assert.equal(parsed.entries[1]?.displayName, "Claude Sonnet 5.5");
});

test("parseAcpCatalog falls back to models.availableModels when configOptions is absent", () => {
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, {
		sessionId: "s2",
		models: AGY_1_5_21_SESSION_NEW_RESULT.models,
	});
	assert.equal(parsed.entries.length, 8);
	assert.equal(parsed.entries[0]?.id, "gemini-4-neon");
	assert.equal(parsed.entries[0]?.displayName, "Gemini 4 Neon");
	assert.deepEqual(parsed.entries[0]?.efforts, ["low", "medium", "high", "xhigh"]);
	assert.equal(parsed.entries.find((e) => e.id === "gemini-pro-orchestrator")?.efforts, undefined);
});

test("toPiModel and toProviderModelConfig map names, thinkingLevelMap, limits, and image input", () => {
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	const neonEntry = parsed.entries.find((e) => e.id === "gemini-4-neon")!;
	const opusEntry = parsed.entries.find((e) => e.id === "claude-opus-5-5")!;
	const orchEntry = parsed.entries.find((e) => e.id === "gemini-pro-orchestrator-neon")!;

	const neonPi = toProviderModelConfig(neonEntry, parsed.promptCapabilities);
	assert.equal(neonPi.id, "gemini-4-neon");
	assert.equal(neonPi.name, "Gemini 4 Neon (agy)");
	assert.equal(neonPi.reasoning, true);
	assert.deepEqual(neonPi.thinkingLevelMap, { off: null, minimal: null, max: null, xhigh: "xhigh" });
	assert.deepEqual(neonPi.input, ["text", "image"]);
	assert.equal(neonPi.contextWindow, 1_000_000);
	assert.equal(neonPi.maxTokens, 65_536);

	const opusPi = toProviderModelConfig(opusEntry, parsed.promptCapabilities);
	assert.equal(opusPi.name, "Claude Opus 5.5 (agy)");
	assert.equal(opusPi.reasoning, true);
	assert.deepEqual(opusPi.thinkingLevelMap, { off: null, minimal: null, max: null, xhigh: null });
	assert.equal(opusPi.contextWindow, 200_000);
	assert.equal(opusPi.maxTokens, 64_000);

	const orchPi = toProviderModelConfig(orchEntry, { image: false, audio: false, embeddedContext: false });
	assert.equal(orchPi.name, "Orchestrator (Neon) (agy)");
	assert.equal(orchPi.reasoning, false);
	assert.equal(orchPi.thinkingLevelMap, undefined);
	assert.deepEqual(orchPi.input, ["text"]);

	// Two-tier Pro model hides medium and xhigh.
	const pro = toPiModel({ full: "gemini-3.1-pro", id: "gemini-3.1-pro", efforts: ["low", "high"] }, ["text"]);
	assert.deepEqual(pro.thinkingLevelMap, { off: null, minimal: null, medium: null, xhigh: null, max: null });
	assert.equal(pro.name, "Gemini 3.1 Pro (agy)");
});

test("defaultLimitsForModel, inputModalitiesFor, thinkingLevelMapFor, and modelDisplayName", () => {
	assert.deepEqual(defaultLimitsForModel("gemini-4-neon"), { contextWindow: 1_000_000, maxTokens: 65_536 });
	assert.deepEqual(defaultLimitsForModel("claude-sonnet-5-5"), { contextWindow: 200_000, maxTokens: 64_000 });
	assert.deepEqual(defaultLimitsForModel("future-model-1"), { contextWindow: 200_000, maxTokens: 32_768 });
	assert.deepEqual(inputModalitiesFor({ image: true, audio: false, embeddedContext: true }), ["text", "image"]);
	assert.deepEqual(inputModalitiesFor({ image: false, audio: false, embeddedContext: false }), ["text"]);
	assert.deepEqual(thinkingLevelMapFor(["low", "medium", "high"]), { off: null, minimal: null, max: null, xhigh: null });
	assert.equal(modelDisplayName("claude-opus-5-5"), "Claude Opus 5.5");
	assert.equal(modelDisplayName("gemini-4-neon"), "Gemini 4 Neon");
});

test("toAgyEffort maps and clamps Pi thinking levels onto supported tiers", () => {
	const fourTiers: AgyEffort[] = ["low", "medium", "high", "xhigh"];
	const threeTiers: AgyEffort[] = ["low", "medium", "high"];
	const twoTiers: AgyEffort[] = ["low", "high"];
	for (const [level, tiers, expected] of [
		["low", threeTiers, "low"],
		["medium", threeTiers, "medium"],
		["high", threeTiers, "high"],
		["xhigh", fourTiers, "xhigh"],
		["low", twoTiers, "low"],
		["high", twoTiers, "high"],
		// Clamped to the nearest supported tier.
		["minimal", threeTiers, "low"],
		["medium", twoTiers, "high"],
		["xhigh", threeTiers, "high"],
		["max", fourTiers, "high"],
		// No level: the cheapest available tier.
		[undefined, fourTiers, "low"],
		[undefined, twoTiers, "low"],
	] as const) {
		assert.equal(toAgyEffort(level, tiers), expected, `${level} on ${tiers.join("/")}`);
	}
});

test("parseSessionConfigState and planConfigOptionSwitches plan minimal mid-session updates", () => {
	const neonState = parseSessionConfigState(AGY_1_5_21_SESSION_NEW_RESULT.configOptions);
	assert.equal(neonState.currentModel, "gemini-4-neon");
	assert.equal(neonState.currentThoughtLevel, "high");
	assert.deepEqual(neonState.thoughtOptions, ["low", "medium", "high", "xhigh"]);

	// Same model + same level -> zero RPCs.
	assert.deepEqual(
		planConfigOptionSwitches(neonState, "gemini-4-neon", "high", ["low", "medium", "high", "xhigh"]),
		[],
	);

	// Thinking-only switch -> only thought_level RPC.
	assert.deepEqual(
		planConfigOptionSwitches(neonState, "gemini-4-neon", "xhigh", ["low", "medium", "high", "xhigh"]),
		[{ configId: "thought_level", value: "xhigh" }],
	);

	// Model switch Gemini 4 Neon (xhigh) -> Claude Sonnet 5.5 clamps xhigh -> high.
	assert.deepEqual(
		planConfigOptionSwitches(neonState, "claude-sonnet-5-5", "xhigh", ["low", "medium", "high"]),
		[
			{ configId: "model", value: "claude-sonnet-5-5" },
			{ configId: "thought_level", value: "high" },
		],
	);

	// Parse post-switch Sonnet configOptions -> thought_level narrowed to 3 tiers.
	const sonnetState = parseSessionConfigState(AGY_1_5_21_SWITCH_TO_SONNET_CONFIG_OPTIONS);
	assert.equal(sonnetState.currentModel, "claude-sonnet-5-5");
	assert.deepEqual(sonnetState.thoughtOptions, ["low", "medium", "high"]);

	// Switch to orchestrator -> model only, no thought_level.
	assert.deepEqual(
		planConfigOptionSwitches(sonnetState, "gemini-pro-orchestrator-neon", "high", undefined),
		[{ configId: "model", value: "gemini-pro-orchestrator-neon" }],
	);

	const orchState = parseSessionConfigState(AGY_1_5_21_SWITCH_TO_ORCHESTRATOR_CONFIG_OPTIONS);
	assert.equal(orchState.currentModel, "gemini-pro-orchestrator-neon");
	assert.equal(orchState.currentThoughtLevel, undefined);
	assert.deepEqual(orchState.thoughtOptions, []);
});

test("spawnAgyRaw enforces stdout cap and fails closed on runaway output", async () => {
	const makeEmitter = (byteCount: number) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-raw-cap-"));
		const bin = path.join(dir, "agy");
		fs.writeFileSync(bin, `#!/bin/sh\nhead -c ${byteCount} /dev/zero | tr '\\0' 'a'\n`, { mode: 0o755 });
		return bin;
	};

	const over = await spawnAgyRaw(makeEmitter(MODELS_OUTPUT_CAP_BYTES + 4096), []);
	assert.equal(over, "");

	const exact = await spawnAgyRaw(makeEmitter(MODELS_OUTPUT_CAP_BYTES), []);
	assert.equal(exact.length, MODELS_OUTPUT_CAP_BYTES);
});
