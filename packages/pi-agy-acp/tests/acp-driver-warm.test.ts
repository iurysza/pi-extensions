import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { AcpDriver } from "../src/acp/driver.js";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));

function readFakeLog(logPath: string): Array<{ method?: string }> {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as { method?: string });
}

test("AcpDriver.warm() pre-creates one session and Turn 1 reuses it without a second session/new", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-warm-"));
	const logPath = path.join(dir, "fake.jsonl");
	const logs: string[] = [];
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "basic", ACP_FAKE_LOG: logPath },
		log: (msg) => logs.push(msg),
	});
	try {
		await driver.warm(dir);
		assert.ok(logs.includes("session-warm-ready"), "warm completes session/new");

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "hello",
		});
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.ok(logs.includes("session-warm-hit"), "Turn 1 consumed the pre-warmed session");

		const rpcMethods = readFakeLog(logPath).map((e) => e.method);
		const newSessionCount = rpcMethods.filter((m) => m === "session/new").length;
		assert.equal(newSessionCount, 1, "only one session/new RPC was issued");
		assert.equal(driver.snapshot().stats.spawns, 1, "only one agy process spawned");
	} finally {
		await driver.close("shutdown");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("AcpDriver.warm() coalesces with an immediate Turn 1 without double-spawning", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-warm-race-"));
	const logPath = path.join(dir, "fake.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "basic", ACP_FAKE_LOG: logPath },
		log: () => {},
	});
	try {
		const warming = driver.warm(dir);
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "hello immediately",
		});
		const [outcome] = await Promise.all([handle.outcome, warming]);
		assert.equal(outcome.status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 1, "concurrent warm + run spawns only one server");
	} finally {
		await driver.close("shutdown");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
