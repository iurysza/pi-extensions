// Unit and integration tests for live ACP model discovery, cache coordination,
// auth-required fallback, and mid-session set_config_option switches.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { AcpDriver } from "../src/acp/driver.js";
import { acpPidDir } from "../src/acp/process-registry.js";
import { AGY_SIGN_IN_INSTRUCTION, AgyAuthRequiredError } from "../src/auth.js";
import { DEFAULT_MODEL_CACHE_TTL_MS, readModelCache, writeModelCache } from "../src/model-cache.js";
import {
	createAgyModelCatalog,
	DEFAULT_COLD_DISCOVERY_TIMEOUT_MS,
	discoverAgyCatalogViaAcp,
} from "../src/model-discovery.js";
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

test("N3: cold-start signed-out notice is not swallowed before UI mounts and reaches session_start", async () => {
	const cachePath = path.join(tempDir(), "models-cache.json");
	let uiMounted = false;
	const uiToasts: string[] = [];

	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath,
		isInstalled: () => true,
		onAuthError: (msg) => {
			if (!uiMounted) return false;
			uiToasts.push(msg);
			return true;
		},
		discover: async () => {
			throw new AgyAuthRequiredError();
		},
	});

	// Cold start before session_start: activeUi is null, so onAuthError returns false.
	await catalog.loadInitial();
	assert.equal(uiToasts.length, 0);
	assert.equal(catalog.lastAuthError, AGY_SIGN_IN_INSTRUCTION);

	// Now session_start runs with a live UI: flushPendingAuthError MUST deliver once.
	uiMounted = true;
	assert.equal(
		catalog.flushPendingAuthError((msg) => {
			uiToasts.push(msg);
			return true;
		}),
		true,
	);
	assert.deepEqual(uiToasts, [AGY_SIGN_IN_INSTRUCTION]);
	// Subsequent flush is deduped.
	assert.equal(catalog.flushPendingAuthError((msg) => uiToasts.push(msg)), false);
	assert.equal(uiToasts.length, 1);
});

test("N4: auth error on session/load fails immediately without onSessionLoadFailed or session/new", async () => {
	const dir = tempDir("agy-load-auth-");
	const logPath = path.join(dir, "rpc.log");
	const serverPath = path.join(dir, "auth-load-server.mjs");
	fs.writeFileSync(
		serverPath,
		`
import fs from "node:fs";
import readline from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
	if (!line.trim()) return;
	fs.appendFileSync(logPath, line + "\\n");
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
		return;
	}
	if (msg.method === "session/load") {
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
		return;
	}
	if (msg.method === "session/new") {
		send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "should-not-happen", configOptions: [] } });
	}
});
`,
		"utf8",
	);

	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [serverPath],
		isolateHome: false,
	});
	let loadFailedHookCalled = false;
	try {
		const h = await driver.run({
			model: "gemini-4-neon",
			effort: "high",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: "existing-session-123",
			prompt: "hello",
			onSessionLoadFailed: () => {
				loadFailedHookCalled = true;
				return undefined;
			},
		});
		const outcome = await h.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.error, AGY_SIGN_IN_INSTRUCTION);
		assert.equal(loadFailedHookCalled, false);

		const methods = fs
			.readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { method?: string }).method);
		assert.deepEqual(methods, ["initialize", "session/load"]);
	} finally {
		await driver.close("shutdown");
	}
});

test("N10: reused turn with unchanged model, effort, and mode sends zero session/set_config_option RPCs", async () => {
	const dir = tempDir("agy-n10-skip-");
	const fakeServer = path.resolve(import.meta.dirname, "helpers/fake-acp-server.mjs");
	const logPath = path.join(dir, "driver-rpc.log");

	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [fakeServer],
		extraEnv: { ACP_FAKE_LOG: logPath, ACP_FAKE_SCENARIO: "happy" },
		isolateHome: false,
	});

	const readConfigRpcs = () =>
		fs
			.readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
			.filter((r) => r.method === "session/set_config_option")
			.map((r) => ({ configId: r.params?.configId, value: r.params?.value }));

	try {
		// Turn 1: fresh session sets model, thought_level, mode.
		const h1 = await driver.run({
			model: "gemini-4-neon",
			effort: "high",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "turn 1",
		});
		const o1 = await h1.outcome;
		assert.equal(o1.status, "OK");
		const afterTurn1 = readConfigRpcs();
		assert.equal(afterTurn1.length, 3);

		// Turn 2: reused session with identical model, effort, mode -> ZERO new config RPCs.
		const h2 = await driver.run({
			model: "gemini-4-neon",
			effort: "high",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: o1.conversationId,
			prompt: "turn 2",
		});
		const o2 = await h2.outcome;
		assert.equal(o2.status, "OK");
		assert.equal(readConfigRpcs().length, 3);

		// Turn 3: change ONLY thought_level -> exactly 1 new config RPC.
		const h3 = await driver.run({
			model: "gemini-4-neon",
			effort: "low",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: o1.conversationId,
			prompt: "turn 3",
		});
		const o3 = await h3.outcome;
		assert.equal(o3.status, "OK");
		const afterTurn3 = readConfigRpcs();
		assert.equal(afterTurn3.length, 4);
		assert.deepEqual(afterTurn3[3], { configId: "thought_level", value: "low" });
	} finally {
		await driver.close("shutdown");
	}
});

test("N5: usageEstimate is resolved once per turn, not on every streamed delta", async () => {
	const dir = tempDir("agy-n5-usage-");
	const fakeServer = path.resolve(import.meta.dirname, "helpers/fake-acp-server.mjs");
	let usageEstimateCalls = 0;

	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [fakeServer],
		extraEnv: { ACP_FAKE_SCENARIO: "think" },
		isolateHome: false,
		usageEstimate: () => {
			usageEstimateCalls++;
			return "estimate";
		},
	});

	try {
		const h = await driver.run({
			model: "gemini-4-neon",
			effort: "high",
			cwd: dir,
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "think and answer",
		});
		const o = await h.outcome;
		assert.equal(o.status, "OK");
		// "think" emits 2 thought chunks + 1 text chunk + initial estimate = 4 estimate points,
		// yet usageEstimate() must be resolved exactly once for the whole turn.
		assert.equal(usageEstimateCalls, 1);
	} finally {
		await driver.close("shutdown");
	}
});

test("Fable discovery nit & N8 cold bound: neutral temp cwd, real Pi VERSION, pid registry cleanup, 4s cold timeout", async () => {
	const { scriptPath, logPath } = makeFakeDiscoveryServer("ok");
	const pidDir = acpPidDir();
	const ownPids = () =>
		fs.existsSync(pidDir) ? fs.readdirSync(pidDir).filter((f) => f.startsWith(`${process.pid}-`)) : [];

	await discoverAgyCatalogViaAcp({
		binary: process.execPath,
		binArgs: [scriptPath],
		// Omit cwd so discovery uses a neutral temp directory.
		timeoutMs: 5_000,
	});

	const rpcs = fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });

	const initParams = rpcs.find((r) => r.method === "initialize")?.params as {
		clientInfo?: { name?: string; version?: string };
	};
	assert.equal(initParams?.clientInfo?.name, "pi");
	assert.equal(initParams?.clientInfo?.version, PI_VERSION);

	const newParams = rpcs.find((r) => r.method === "session/new")?.params as { cwd?: string };
	assert.ok(newParams?.cwd && newParams.cwd !== process.cwd(), "discovery must not pass project cwd");
	assert.equal(fs.existsSync(newParams.cwd), false, "neutral temp cwd must be cleaned up");

	// Verify discovery registers a pid file while running and removes it on exit.
	const hang = makeFakeDiscoveryServer("hang");
	const ac = new AbortController();
	let sawOwnPidDuringRun = false;
	const probePromise = discoverAgyCatalogViaAcp({
		binary: process.execPath,
		binArgs: [hang.scriptPath],
		timeoutMs: 5_000,
		signal: ac.signal,
	});
	for (let i = 0; i < 40; i++) {
		if (ownPids().length > 0) {
			sawOwnPidDuringRun = true;
			break;
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	ac.abort();
	await assert.rejects(() => probePromise);
	assert.equal(sawOwnPidDuringRun, true, "discovery must register child pid in acp-pids while running");
	assert.deepEqual(ownPids(), [], "discovery pid record must be cleaned up after exit");

	// Verify cold loadInitial passes the tighter 4s bound by default.
	let observedTimeout: number | undefined;
	const catalog = createAgyModelCatalog({
		binary: "agy",
		cachePath: path.join(tempDir(), "models-cache.json"),
		isInstalled: () => true,
		discover: async (opts) => {
			observedTimeout = opts.timeoutMs;
			return parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
		},
	});
	await catalog.loadInitial();
	assert.equal(observedTimeout, DEFAULT_COLD_DISCOVERY_TIMEOUT_MS);
	assert.equal(DEFAULT_COLD_DISCOVERY_TIMEOUT_MS, 4_000);
});

test("CI EPIPE regression: fake agy that exits immediately before stdin write rejects cleanly with zero unhandled errors", async () => {
	const dir = tempDir("agy-epipe-");
	const fastExitBin = path.join(dir, "agy");
	// Mimics gate-session's stub binary that prints a version string and exits immediately
	// without reading stdin, triggering an async EPIPE on proc.stdin.write.
	fs.writeFileSync(fastExitBin, "#!/bin/sh\necho 1.5.21\nexit 0\n", { mode: 0o755 });

	const uncaught: unknown[] = [];
	const onUncaught = (err: unknown) => uncaught.push(err);
	process.on("uncaughtException", onUncaught);
	try {
		// Run several times in parallel + sequentially to exercise the EPIPE timing window.
		await Promise.all(
			Array.from({ length: 12 }, () =>
				assert.rejects(
					() =>
						discoverAgyCatalogViaAcp({
							binary: fastExitBin,
							binArgs: ["acp", "--stdio"],
							timeoutMs: 3_000,
						}),
					(err: unknown) => err instanceof Error,
				),
			),
		);
		// Let any async stream error events drain.
		await new Promise((r) => setTimeout(r, 50));
		assert.deepEqual(uncaught, [], "fast-exiting agy must never emit an uncaught EPIPE exception");
	} finally {
		process.off("uncaughtException", onUncaught);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
