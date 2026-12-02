// Regression tests for N8: sessions that never use `agy` must not start the
// bridge listener, scan skills, or spawn `agy --version` on `session_start`.
// Selecting an agy model (`model_select`) or invoking `/agy` activates them lazily.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const spyStartMcp = vi.fn();
const spyScanSkills = vi.fn();
const spyCheckVersion = vi.fn();

vi.mock("../src/mcp-server.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/mcp-server.js")>();
	return {
		...actual,
		startMcpServer: (...args: Parameters<typeof actual.startMcpServer>) => {
			spyStartMcp();
			return actual.startMcpServer(...args);
		},
	};
});

vi.mock("../src/skills.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/skills.js")>();
	return {
		...actual,
		scanSkills: (...args: Parameters<typeof actual.scanSkills>) => {
			spyScanSkills();
			return actual.scanSkills(...args);
		},
	};
});

vi.mock("../src/agy-version.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/agy-version.js")>();
	return {
		...actual,
		checkAgyCliVersion: (...args: Parameters<typeof actual.checkAgyCliVersion>) => {
			spyCheckVersion();
			return Promise.resolve({ status: "ok" as const, raw: "1.5.21", version: "1.5.21" });
		},
	};
});

import factory from "../src/main.js";
import { writeModelCache } from "../src/model-cache.js";

test("N8: non-agy session_start skips bridge listener, skill scan, and agy --version until agy model_select", async () => {
	spyStartMcp.mockClear();
	spyScanSkills.mockClear();
	spyCheckVersion.mockClear();

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-n8-defer-"));
	const agentDir = path.join(dir, "agent");
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevAgyBin = process.env.AGY_BIN;
	const fakeBin = path.join(dir, "agy");
	fs.writeFileSync(fakeBin, "#!/bin/sh\necho 1.5.21\n", { mode: 0o755 });

	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.AGY_BIN = fakeBin;

	writeModelCache(
		{
			fetchedAt: Date.now(),
			agentVersion: "1.5.21",
			promptCapabilities: { image: true, audio: false, embeddedContext: true },
			entries: [{ id: "gemini-4-neon", full: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] }],
		},
		path.join(agentDir, "pi-agy-acp", "models-cache.json"),
	);

	const handlers: Record<string, Array<(...args: unknown[]) => unknown>> = {};
	const commands: Record<string, { handler: (...args: unknown[]) => unknown }> = {};

	const pi = {
		registerProvider: () => {},
		registerCommand: (name: string, def: { handler: (...args: unknown[]) => unknown }) => {
			commands[name] = def;
		},
		registerTool: () => {},
		registerMessageRenderer: () => {},
		registerEntryRenderer: () => {},
		getAllTools: () => [],
		getActiveTools: () => [],
		events: { on: () => () => {}, emit: () => {} },
		on: (name: string, handler: (...args: unknown[]) => unknown) => {
			(handlers[name] ??= []).push(handler);
		},
	} as unknown as ExtensionAPI;

	const makeCtx = (provider: string) => ({
		hasUI: false,
		mode: "print",
		cwd: dir,
		model: { provider, id: provider === "agy" ? "gemini-4-neon" : "claude-sonnet-4-5" },
		ui: { notify: () => {}, setStatus: () => {} },
		isProjectTrusted: () => false,
		sessionManager: { getEntries: () => [], getSessionId: () => "sess-n8" },
	});

	try {
		await factory(pi);
		// Start a session on a non-agy model (Anthropic).
		for (const h of handlers["session_start"] ?? []) {
			await h({ reason: "startup" }, makeCtx("anthropic"));
		}

		assert.equal(spyStartMcp.mock.calls.length, 0, "non-agy session must not start MCP bridge listener");
		assert.equal(spyScanSkills.mock.calls.length, 0, "non-agy session must not scan skills");
		assert.equal(spyCheckVersion.mock.calls.length, 0, "non-agy session must not spawn agy --version");

		// Switch to an agy model via model_select -> activates lazily.
		for (const h of handlers["model_select"] ?? []) {
			await h({ model: { provider: "agy", api: "agy-bridge", id: "gemini-4-neon" }, source: "set" }, makeCtx("agy"));
		}
		// Allow deferred activation promise to settle.
		await new Promise((r) => setTimeout(r, 150));

		assert.equal(spyStartMcp.mock.calls.length, 1, "agy model_select must start MCP bridge listener");
		assert.equal(spyScanSkills.mock.calls.length, 1, "agy model_select must scan skills");
		assert.equal(spyCheckVersion.mock.calls.length, 1, "agy model_select must run agy version check");
	} finally {
		for (const h of handlers["session_shutdown"] ?? []) {
			await h({ reason: "quit" }, makeCtx("agy"));
		}
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevAgyBin === undefined) delete process.env.AGY_BIN;
		else process.env.AGY_BIN = prevAgyBin;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
