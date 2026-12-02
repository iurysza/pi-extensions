// Unit tests for the on-disk ACP model cache (src/model-cache.ts).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
	DEFAULT_MODEL_CACHE_TTL_MS,
	getModelCacheTtlMs,
	isModelCacheDisabled,
	isModelCacheFresh,
	MODEL_CACHE_DISABLE_ENV,
	MODEL_CACHE_TTL_ENV,
	MODEL_CACHE_VERSION,
	readModelCache,
	writeModelCache,
} from "../src/model-cache.js";
import { parseAcpCatalog } from "../src/models.js";
import {
	AGY_1_5_21_INITIALIZE_RESULT,
	AGY_1_5_21_SESSION_NEW_RESULT,
} from "./fixtures/agy-1.5.21-acp.js";

function tempCachePath(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-model-cache-")), "models-cache.json");
}

test("writeModelCache + readModelCache round-trips full agy 1.5.21 catalog with mode 0600", () => {
	const cachePath = tempCachePath();
	const parsed = parseAcpCatalog(AGY_1_5_21_INITIALIZE_RESULT, AGY_1_5_21_SESSION_NEW_RESULT);
	const fetchedAt = 1_800_000_000_000;

	const ok = writeModelCache(
		{
			fetchedAt,
			agentVersion: parsed.agentVersion,
			promptCapabilities: parsed.promptCapabilities,
			entries: parsed.entries,
		},
		cachePath,
	);
	assert.equal(ok, true);

	if (process.platform !== "win32") {
		const mode = fs.statSync(cachePath).mode & 0o777;
		assert.equal(mode, 0o600);
	}

	const loaded = readModelCache(cachePath, { now: fetchedAt + 1000 });
	assert.ok(loaded);
	assert.equal(loaded.version, MODEL_CACHE_VERSION);
	assert.equal(loaded.fetchedAt, fetchedAt);
	assert.equal(loaded.agentVersion, "1.5.21");
	assert.deepEqual(loaded.promptCapabilities, { image: true, audio: false, embeddedContext: true });
	assert.equal(loaded.entries.length, 8);
	assert.deepEqual(loaded.entries[0]?.efforts, ["low", "medium", "high", "xhigh"]);
});

test("isModelCacheFresh checks TTL boundaries accurately", () => {
	const fetchedAt = 1_800_000_000_000;
	assert.equal(isModelCacheFresh({ fetchedAt }, fetchedAt + 1000, DEFAULT_MODEL_CACHE_TTL_MS), true);
	assert.equal(isModelCacheFresh({ fetchedAt }, fetchedAt + DEFAULT_MODEL_CACHE_TTL_MS - 1, DEFAULT_MODEL_CACHE_TTL_MS), true);
	assert.equal(isModelCacheFresh({ fetchedAt }, fetchedAt + DEFAULT_MODEL_CACHE_TTL_MS, DEFAULT_MODEL_CACHE_TTL_MS), false);
	assert.equal(isModelCacheFresh({ fetchedAt }, fetchedAt + 10, 0), false);
});

test("readModelCache rejects missing, corrupt, legacy v1, empty, or future-skewed files", () => {
	const now = 1_800_000_000_000;

	assert.equal(readModelCache(tempCachePath(), { now }), null);

	const corrupt = tempCachePath();
	fs.writeFileSync(corrupt, "{not json");
	assert.equal(readModelCache(corrupt, { now }), null);

	// Legacy v1 CLI-raw format must be rejected cleanly so ACP discovery replaces it.
	const legacy = tempCachePath();
	fs.writeFileSync(legacy, JSON.stringify({ raw: "gemini-4-neon-high", savedAt: now }));
	assert.equal(readModelCache(legacy, { now }), null);

	// Empty entries must be rejected.
	const empty = tempCachePath();
	fs.writeFileSync(
		empty,
		JSON.stringify({
			version: MODEL_CACHE_VERSION,
			fetchedAt: now,
			promptCapabilities: { image: true, audio: false, embeddedContext: true },
			entries: [],
		}),
	);
	assert.equal(readModelCache(empty, { now }), null);

	// Future clock skew past 5 min must be rejected.
	const skewed = tempCachePath();
	fs.writeFileSync(
		skewed,
		JSON.stringify({
			version: MODEL_CACHE_VERSION,
			fetchedAt: now + 10 * 60_000,
			promptCapabilities: { image: true, audio: false, embeddedContext: true },
			entries: [{ id: "gemini-4-neon", full: "gemini-4-neon" }],
		}),
	);
	assert.equal(readModelCache(skewed, { now }), null);
});

test("writeModelCache refuses empty catalogs", () => {
	const cachePath = tempCachePath();
	const wrote = writeModelCache(
		{
			promptCapabilities: { image: true, audio: false, embeddedContext: true },
			entries: [],
		},
		cachePath,
	);
	assert.equal(wrote, false);
	assert.equal(fs.existsSync(cachePath), false);
});

test("environment variables disable caching or override TTL", () => {
	const cachePath = tempCachePath();
	const disabledEnv = { [MODEL_CACHE_DISABLE_ENV]: "1" };

	assert.equal(isModelCacheDisabled(disabledEnv), true);
	assert.equal(isModelCacheDisabled({}), false);
	assert.equal(
		writeModelCache(
			{
				promptCapabilities: { image: true, audio: false, embeddedContext: true },
				entries: [{ id: "gemini-4-neon", full: "gemini-4-neon" }],
			},
			cachePath,
			{ env: disabledEnv },
		),
		false,
	);

	assert.equal(getModelCacheTtlMs({ [MODEL_CACHE_TTL_ENV]: "60000" }), 60_000);
	assert.equal(getModelCacheTtlMs({ [MODEL_CACHE_TTL_ENV]: "-5" }), DEFAULT_MODEL_CACHE_TTL_MS);
	assert.equal(getModelCacheTtlMs({ [MODEL_CACHE_TTL_ENV]: "nope" }), DEFAULT_MODEL_CACHE_TTL_MS);
	assert.equal(getModelCacheTtlMs({}), DEFAULT_MODEL_CACHE_TTL_MS);
});
