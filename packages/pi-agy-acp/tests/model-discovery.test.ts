// Unit and integration tests for live ACP model discovery, cache coordination,
// auth-required fallback, and mid-session set_config_option switches.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { AcpDriver } from "../src/acp/driver.js";
import { AGY_SIGN_IN_INSTRUCTION, AgyAuthRequiredError } from "../src/auth.js";
import { DEFAULT_MODEL_CACHE_TTL_MS, readModelCache, writeModelCache } from "../src/model-cache.js";
import { createAgyModelCatalog, discoverAgyCatalogViaAcp } from "../src/model-discovery.js";
import { parseAcpCatalog } from "../src/models.js";
import {
	AGY_1_5_21_AUTH_REQUIRED_ERROR,
	AGY_1_5_21_INITIALIZE_RESULT,
	AGY_1_5_21_SESSION_NEW_RESULT,
} from "./fixtures/agy-1.5.21-acp.js";

function tempDir(prefix = "agy-model-disc-"): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeDiscoveryServer(mode: "ok" | "auth-required" | "hang"): { scriptPath: string; logPath: string } {
	const dir = tempDir("agy-fake-acp-");
	const scriptPath = path.join(dir, "server.mjs");
	const logPath = path.join(dir, "rpc.log");
	const initJson = JSON.stringify(AGY_1_5_21_INITIALIZE_RESULT);
	const sessionNewJson = JSON.stringify(AGY_1_5_21_SESSION_NEW_RESULT);
	const authErrJson = JSON.stringify(AGY_1_5_21_AUTH_REQUIRED_ERROR.error);

	const source = `
import fs from "node:fs";
import readline from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const mode = ${JSON.stringify(mode)};
const initResult = ${initJson};
const sessionNewResult = ${sessionNewJson};
const authErr = ${authErrJson};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
	if (!line.trim()) return;
	fs.appendFileSync(logPath, line + "\\n");
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: initResult });
		return;
	}
	if (msg.method === "session/new") {
		if (mode === "auth-required") {
			send({ jsonrpc: "2.0", id: msg.id, error: authErr });
			return;
		}
		if (mode === "hang") return;
		send({ jsonrpc: "2.0", id: msg.id, result: sessionNewResult });
		return;
	}
	if (msg.method === "session/close") {
		send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
});
`;
	fs.writeFileSync(scriptPath, source, "utf8");
	return { scriptPath, logPath };
}

function makeRefreshContext(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
	return {
		allowNetwork: true,
		force: false,
		signal: new AbortController().signal,
		publish: async () => true,
		...overrides,
	};
}

test("discoverAgyCatalogViaAcp exchanges initialize + session/new + session/close and parses real agy 1.5.21 fixtures", async () => {
	const { scriptPath, logPath } = makeFakeDiscoveryServer("ok");
	const parsed = await discoverAgyCatalogViaAcp({
		binary: process.execPath,
		binArgs: [scriptPath],
		cwd: process.cwd(),
		timeoutMs: 5_000,
	});

	assert.equal(parsed.entries.length, 8);
	assert.equal(parsed.agentVersion, "1.5.21");
	assert.equal(parsed.promptCapabilities.image, true);
	assert.equal(parsed.entries[0]?.id, "gemini-4-neon");
	assert.equal(parsed.entries.find((e) => e.id === "claude-opus-5-5")?.displayName, "Claude Opus 5.5");

	const methods = fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.map((l) => (JSON.parse(l) as { method?: string }).method);
	assert.deepEqual(methods, ["initialize", "session/new", "session/close"]);
});

test("discoverAgyCatalogViaAcp throws AgyAuthRequiredError on captured -32000 Authentication required", async () => {
	const { scriptPath } = makeFakeDiscoveryServer("auth-required");
	await assert.rejects(
		() =>
			discoverAgyCatalogViaAcp({
				binary: process.execPath,
				binArgs: [scriptPath],
				cwd: process.cwd(),
				timeoutMs: 5_000,
			}),
		(err: unknown) => {
			assert.ok(err instanceof AgyAuthRequiredError);
			assert.equal(err.code, -32000);
			assert.equal(err.message, AGY_SIGN_IN_INSTRUCTION);
			return true;
		},
	);
});

test("discoverAgyCatalogViaAcp aborts promptly on AbortSignal", async () => {
	const { scriptPath } = makeFakeDiscoveryServer("hang");
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 120);
	await assert.rejects(
		() =>
			discoverAgyCatalogViaAcp({
				binary: process.execPath,
				binArgs: [scriptPath],
				cwd: process.cwd(),
				timeoutMs: 5_000,
				signal: ac.signal,
			}),
		(err: unknown) => err instanceof Error && err.name === "AbortError",
	);
});

test("createAgyModelCatalog: warm fresh cache skips discovery on loadInitial and refreshModels", async () => {
	const cachePath = path.join(tempDir(), "models-cache.json");
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	const nowMs = 1_800_000_000_000;
	writeModelCache(
		{
			fetchedAt: nowMs - 60_000,
			agentVersion: parsed.agentVersion,
			promptCapabilities: parsed.promptCapabilities,
			entries: parsed.entries,
		},
		cachePath,
	);

	let discoverCalls = 0;
	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath,
		now: () => nowMs,
		isInstalled: () => true,
		discover: async () => {
			discoverCalls++;
			return parsed;
		},
	});

	await catalog.loadInitial();
	assert.equal(discoverCalls, 0);
	assert.equal(catalog.source, "cache");
	assert.equal(catalog.entries.length, 8);

	// Non-forced refresh while fresh does not spawn agy.
	const refreshed = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true, force: false }));
	assert.equal(discoverCalls, 0);
	assert.equal(refreshed.length, 8);

	// Forced refresh bypasses freshness check.
	await catalog.refreshModels(makeRefreshContext({ allowNetwork: true, force: true }));
	assert.equal(discoverCalls, 1);
	assert.equal(catalog.source, "live");
});

test("createAgyModelCatalog: stale cache loads instantly, then refreshModels updates entries in place", async () => {
	const cachePath = path.join(tempDir(), "models-cache.json");
	const nowMs = 1_800_000_000_000;
	writeModelCache(
		{
			fetchedAt: nowMs - DEFAULT_MODEL_CACHE_TTL_MS - 60_000,
			promptCapabilities: { image: false, audio: false, embeddedContext: false },
			entries: [{ id: "gemini-4-neon", full: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "high"] }],
		},
		cachePath,
	);

	const liveParsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	let discoverCalls = 0;
	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath,
		now: () => nowMs,
		isInstalled: () => true,
		discover: async () => {
			discoverCalls++;
			return liveParsed;
		},
	});

	// Keep the original entries array reference (just like createStreamSimple does).
	const sharedEntriesRef = catalog.entries;
	await catalog.loadInitial();
	assert.equal(discoverCalls, 0);
	assert.equal(sharedEntriesRef.length, 1);

	// Offline refresh stays on cache.
	await catalog.refreshModels(makeRefreshContext({ allowNetwork: false }));
	assert.equal(discoverCalls, 0);

	// Online refresh updates the SAME array in place and persists to disk.
	const updated = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true }));
	assert.equal(discoverCalls, 1);
	assert.equal(updated.length, 8);
	assert.equal(sharedEntriesRef.length, 8);
	assert.equal(catalog.promptCapabilities.image, true);
	assert.equal(readModelCache(cachePath, { now: nowMs })?.entries.length, 8);
});

test("createAgyModelCatalog: auth error notifies once and falls back to cached models", async () => {
	const cachePath = path.join(tempDir(), "models-cache.json");
	const nowMs = 1_800_000_000_000;
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	writeModelCache(
		{
			fetchedAt: nowMs - DEFAULT_MODEL_CACHE_TTL_MS - 1_000,
			agentVersion: "1.5.21",
			promptCapabilities: parsed.promptCapabilities,
			entries: parsed.entries,
		},
		cachePath,
	);

	const notifications: string[] = [];
	let failAuth = true;
	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath,
		now: () => nowMs,
		isInstalled: () => true,
		onAuthError: (msg) => notifications.push(msg),
		discover: async () => {
			if (failAuth) throw new AgyAuthRequiredError(AGY_SIGN_IN_INSTRUCTION, "session/new");
			return parsed;
		},
	});

	await catalog.loadInitial();
	const first = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true }));
	assert.equal(first.length, 8);
	assert.equal(catalog.source, "cache-fallback");
	assert.equal(catalog.lastAuthError, AGY_SIGN_IN_INSTRUCTION);
	assert.equal(notifications.length, 1);

	// Second refresh while still signed out does not spam duplicate errors.
	const second = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true, force: true }));
	assert.equal(second.length, 8);
	assert.equal(notifications.length, 1);

	// After user signs in, live refresh succeeds and clears lastAuthError.
	failAuth = false;
	const recovered = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true, force: true }));
	assert.equal(recovered.length, 8);
	assert.equal(catalog.source, "live");
	assert.equal(catalog.lastAuthError, null);
});

test("createAgyModelCatalog: cold start with no cache discovers live; auth error leaves empty list and populates live after sign-in", async () => {
	const cachePath = path.join(tempDir(), "models-cache.json");
	const liveParsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	let signedIn = false;

	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath,
		isInstalled: () => true,
		discover: async () => {
			if (!signedIn) throw new AgyAuthRequiredError();
			return liveParsed;
		},
	});

	await catalog.loadInitial();
	assert.equal(catalog.entries.length, 0);
	assert.equal(catalog.lastAuthError, AGY_SIGN_IN_INSTRUCTION);

	const flushed: string[] = [];
	assert.equal(catalog.flushPendingAuthError((m) => flushed.push(m)), true);
	assert.equal(catalog.flushPendingAuthError((m) => flushed.push(m)), false);
	assert.deepEqual(flushed, [AGY_SIGN_IN_INSTRUCTION]);

	// User signs in -> refreshModels populates models live without Pi restart.
	signedIn = true;
	const models = await catalog.refreshModels(makeRefreshContext({ allowNetwork: true }));
	assert.equal(models.length, 8);
	assert.equal(catalog.entries.length, 8);
	assert.equal(catalog.lastAuthError, null);
});

test("mid-session model and thinking switches apply via session/set_config_option without respawning agy", async () => {
	const dir = tempDir("agy-switch-driver-");
	const fakeServer = path.resolve(import.meta.dirname, "helpers/fake-acp-server.mjs");
	const logPath = path.join(dir, "driver-rpc.log");

	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [fakeServer],
		extraEnv: { ACP_FAKE_LOG: logPath, ACP_FAKE_SCENARIO: "happy" },
		isolateHome: false,
	});

	try {
		// Turn 1: Gemini 4 Neon (xhigh)
		const h1 = await driver.run({
			model: "gemini-4-neon",
			effort: "xhigh",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "turn 1",
		});
		const o1 = await h1.outcome;
		assert.equal(o1.status, "OK");
		assert.ok(o1.conversationId);

		// Turn 2: Switch mid-session to Claude Sonnet 5.5 (medium) on SAME session
		const h2 = await driver.run({
			model: "claude-sonnet-5-5",
			effort: "medium",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: o1.conversationId,
			prompt: "turn 2",
		});
		const o2 = await h2.outcome;
		assert.equal(o2.status, "OK");
		assert.equal(o2.conversationId, o1.conversationId);

		// Turn 3: Switch mid-session to Orchestrator (no effort) on SAME session
		const h3 = await driver.run({
			model: "gemini-pro-orchestrator-neon",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: o1.conversationId,
			prompt: "turn 3",
		});
		const o3 = await h3.outcome;
		assert.equal(o3.status, "OK");
		assert.equal(o3.conversationId, o1.conversationId);

		// Verify ONE persistent agy process served all 3 turns (zero respawns).
		assert.equal(driver.snapshot().stats.spawns, 1);

		const requests = fs
			.readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
			.filter((r) => r.method === "session/set_config_option")
			.map((r) => ({ configId: r.params?.configId, value: r.params?.value }));

		assert.deepEqual(
			requests.filter((r) => r.configId === "model" || r.configId === "thought_level"),
			[
				{ configId: "model", value: "gemini-4-neon" },
				{ configId: "thought_level", value: "xhigh" },
				{ configId: "model", value: "claude-sonnet-5-5" },
				{ configId: "thought_level", value: "medium" },
				{ configId: "model", value: "gemini-pro-orchestrator-neon" },
			],
		);
	} finally {
		await driver.close("shutdown");
	}
});
