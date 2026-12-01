// readOnly + plan-shaped provider turns are fail-closed (issue #3 follow-up,
// probed 2026-10-07, upstream google-antigravity/antigravity-cli#1181: NO agy
// path enforces review-only - plan mode stages a plan and executes the write
// in the same turn). Tests: config precedence (fail-closed env parse) and the
// visible ACP turn refusal. All env-driven: AGY_READONLY / AGY_MODE win over
// any on-disk config, so tests never touch the real config file.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { loadConfig, saveConfig } from "../src/config.js";
import { createStreamSimple, ToolRoundTrips } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverTurnRequest, TurnDriver } from "../src/driver-types.js";
import type { Model, Api } from "@earendil-works/pi-ai";
import { normalizeContext, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";

// Helpers that create temp dirs register them here; vitest's global afterAll
// removes them (captureTurn has no natural finally).
const tempDirs: string[] = [];
afterAll(() => {
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function withEnvsSync<T>(values: Record<string, string | undefined>, fn: () => T): T {
	const prevs = Object.entries(values).map(([k]) => [k, process.env[k]] as const);
	for (const [k, v] of Object.entries(values)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const [k, prev] of prevs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
	}
}

async function withEnvs(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	// Await fn INSIDE the env window: restoring in a sync finally around a
	// returned promise would unset AGY_READONLY/AGY_MODE while the turn is
	// still awaiting, and the run would silently read the real config.
	const prevs = Object.entries(values).map(([k]) => [k, process.env[k]] as const);
	for (const [k, v] of Object.entries(values)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		await fn();
	} finally {
		for (const [k, prev] of prevs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
	}
}

// --- 1. Config precedence ---------------------------------------------------

test("config: AGY_READONLY env wins over file; file key parses; default false", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ro-config-"));
	const cfgPath = path.join(dir, "config.json");
	try {
		// Default: absent everywhere.
		const off = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
		assert.equal(off.readOnly, false);
		// File key on.
		fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: true }));
		const fromFile = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
		assert.equal(fromFile.readOnly, true);
		// Env wins over the file (off): explicit falsities.
		fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: true }));
		assert.equal(withEnvsSync({ AGY_READONLY: "0" }, () => loadConfig(cfgPath)).readOnly, false);
		assert.equal(withEnvsSync({ AGY_READONLY: "false" }, () => loadConfig(cfgPath)).readOnly, false);
		assert.equal(withEnvsSync({ AGY_READONLY: "off" }, () => loadConfig(cfgPath)).readOnly, false);
		assert.equal(withEnvsSync({ AGY_READONLY: "" }, () => loadConfig(cfgPath)).readOnly, false);
		// Fail-closed parse: env set to anything else means ON. A safety knob
		// must not silently turn off on typos or unexpected spellings.
		fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: false }));
		assert.equal(withEnvsSync({ AGY_READONLY: "1" }, () => loadConfig(cfgPath)).readOnly, true);
		assert.equal(withEnvsSync({ AGY_READONLY: "true" }, () => loadConfig(cfgPath)).readOnly, true);
		assert.equal(withEnvsSync({ AGY_READONLY: "on" }, () => loadConfig(cfgPath)).readOnly, true);
		assert.equal(withEnvsSync({ AGY_READONLY: " 1" }, () => loadConfig(cfgPath)).readOnly, true);
		assert.equal(withEnvsSync({ AGY_READONLY: "yes-please" }, () => loadConfig(cfgPath)).readOnly, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- 1b. readOnly config.json file path fails closed (issue #23) ------------

// The AGY_READONLY env grammar, mirrored on the file path: empty string,
// spelled-out falsities, and the JSON number 0 are OFF, every other present
// value is ON so a typo can never silently disable the safety knob. Values
// outside the grammar warn via parseWarnings; /agy doctor surfaces them.
test("config: readOnly file key parses the documented grammar, fails closed on junk (issue #23)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ro-config-"));
	const cfgPath = path.join(dir, "config.json");
	try {
		// Recognized grammar: JSON booleans, the JSON numbers 0/1, the /agy
		// vocabulary (case/whitespace tolerated), and the explicit blank.
		// Recognized values must parse warning-free: a spurious warning
		// destroys the /agy doctor signal for genuinely unparseable values.
		const off: unknown[] = [false, 0, "off", "false", "0", " OFF ", "False", ""];
		const on: unknown[] = [true, 1, "on", "true", "1", " ON "];
		for (const v of [...off, ...on]) {
			fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: v }));
			const expected = off.includes(v) ? false : true;
			const c = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
			assert.equal(c.readOnly, expected, `readOnly ${JSON.stringify(v)} must read as ${expected}`);
			assert.equal(c.parseWarnings, undefined, `readOnly ${JSON.stringify(v)} must parse without warnings`);
		}
		// Absent or null: the false default, silently.
		fs.writeFileSync(cfgPath, JSON.stringify({}));
		let c = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
		assert.equal(c.readOnly, false);
		assert.equal(c.parseWarnings, undefined);
		fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: null }));
		c = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
		assert.equal(c.readOnly, false);
		assert.equal(c.parseWarnings, undefined);
		// Values outside the grammar: fail closed ON with a warning.
		for (const v of ["  ", "yes-please", 2, -1, 0.5, { a: 1 }]) {
			fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: v }));
			c = withEnvsSync({ AGY_READONLY: undefined }, () => loadConfig(cfgPath));
			assert.equal(c.readOnly, true, `readOnly junk ${JSON.stringify(v)} must fail closed`);
			assert.ok(c.parseWarnings?.some((w) => w.includes("readOnly")));
		}
		// Env still wins over a string file value.
		fs.writeFileSync(cfgPath, JSON.stringify({ readOnly: "on" }));
		assert.equal(withEnvsSync({ AGY_READONLY: "off" }, () => loadConfig(cfgPath)).readOnly, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- 2. Provider fail-closed refusals ---------------------------------------

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini Flash",
	api: "agy-bridge" as Api,
	provider: "agy",
	baseUrl: "agy-bridge://agy",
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

function capturingDriver(seen: { opts?: DriverTurnRequest }): TurnDriver {
	return {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			return {
				id: "fake-turn",
				outcome: Promise.resolve({ status: "OK", response: "ok", finished: true, aborted: false }),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as unknown as TurnDriver;
}

async function captureTurn(
	gateUnavailable?: () => string | undefined,
): Promise<{ opts?: DriverTurnRequest; events: unknown[] }> {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver = capturingDriver(seen);
	const roDir = fs.mkdtempSync(path.join(os.tmpdir(), "ro-prov-"));
	tempDirs.push(roDir);
	const streamSimple = createStreamSimple({
		entries: [],
		store: new SessionStore(path.join(roDir, "sessions.json")),
		driver,
		roundTrips: new ToolRoundTrips(driver),
		gateUnavailable,
	});
	const stream = streamSimple(
		{ ...model },
		contextWith("ignored by fake"),
		{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
	);
	const events: unknown[] = [];
	for await (const ev of stream) events.push(ev);
	return { opts: seen.opts, events };
}

test("provider: plan turn is refused on ACP (unified message)", async () => {
	await withEnvs({ AGY_READONLY: "0", AGY_MODE: "plan" }, async () => {
		const { opts, events } = await captureTurn();
		assert.equal(opts, undefined);
		assert.match(JSON.stringify(events), /Plan mode cannot be enforced on provider turns/);
	});
});

test("provider: readOnly on ACP refuses with the readOnly message", async () => {
	await withEnvs({ AGY_READONLY: "1", AGY_MODE: "accept-edits" }, async () => {
		const { opts, events } = await captureTurn();
		assert.equal(opts, undefined);
		assert.match(JSON.stringify(events), /readOnly cannot be enforced on provider turns/);
	});
});

test("provider: readOnly wins over mode plan in the refusal message", async () => {
	await withEnvs({ AGY_READONLY: "1", AGY_MODE: "plan" }, async () => {
		const { events } = await captureTurn();
		const s = JSON.stringify(events);
		assert.match(s, /readOnly cannot be enforced on provider turns/);
		assert.doesNotMatch(s, /Plan mode cannot be enforced/);
	});
});

test("provider: refusals finalize exactly once (single occurrence of the message)", async () => {
	await withEnvs({ AGY_READONLY: "1", AGY_MODE: "accept-edits" }, async () => {
		const { events } = await captureTurn();
		const occurrences = (JSON.stringify(events).match(/readOnly cannot be enforced on provider turns/g) || []).length;
		assert.equal(occurrences, 1, "the refusal text must appear exactly once in the stream");
	});
});

test("provider: a required approval gate that is not staged refuses the turn", async () => {
	await withEnvs({ AGY_READONLY: "0", AGY_MODE: "accept-edits" }, async () => {
		const refused = await captureTurn(() => "MCP listener failed: test");
		assert.equal(refused.opts, undefined, "an ungated turn must not reach the driver");
		assert.match(JSON.stringify(refused.events), /approval gate is required but not active \(MCP listener failed: test\)/);
		const allowed = await captureTurn(() => undefined);
		assert.ok(allowed.opts, "a staged (or unrequired) gate must not refuse");
	});
});

test("provider: normal accept-edits turn still reaches the driver unchanged", async () => {
	await withEnvs({ AGY_READONLY: "0", AGY_MODE: "accept-edits" }, async () => {
		const { opts } = await captureTurn();
		assert.ok(opts, "the working config must not be refused");
		assert.equal(opts.mode, "accept-edits");
	});
});

test("saveConfig: env overrides are not baked into the file; null nested keys tolerated", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ro-save-"));
	const cfgPath = path.join(dir, "config.json");
	try {
		// Legacy/hand-edited file: readOnly false on disk, null nested objects,
		// plus a legacy approvals key that normalization must drop.
		fs.writeFileSync(
			cfgPath,
			JSON.stringify({ readOnly: false, acp: null, approvals: { legacy: true } }),
		);
		withEnvsSync({ AGY_READONLY: "1" }, () => {
			const saved = saveConfig({ mode: "accept-edits" }, cfgPath);
			// The persisted merge follows the FILE (env must not bake in)...
			assert.equal(saved.readOnly, false);
			// ...while loadConfig still honors the env at read time.
			assert.equal(loadConfig(cfgPath).readOnly, true);
			const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			assert.equal(raw.readOnly, false, "env-derived values must not persist to disk");
			assert.equal(raw.mode, "accept-edits");
			// The null nested objects were normalized instead of crashing.
			assert.deepEqual(raw.acp, { usageEstimate: "estimate", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: false });
			assert.deepEqual(raw.approvals, { gateMode: "auto", mode: "ask" });
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
