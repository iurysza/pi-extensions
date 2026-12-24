// Unit tests for the agy CLI version gate (src/agy-version.ts).
//
// Covers triple parsing (bare, prefixed, banner, missing), numeric compare,
// the verdict classifier for every status, and the memoized subprocess check
// against fake binaries (ok / unsupported / development / invalid /
// unavailable / memoization). No real agy needed.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
	agyVersionVerdict,
	checkAgyCliVersion,
	compareVersionTuples,
	describeAgyVersionCheck,
	parseAgyVersionTriple,
	resetAgyVersionCache,
	agyUpdateMessage,
} from "../src/agy-version.js";

/** A fake binary printing `output` to stdout and exiting 0. */
function makeFakeBinary(output: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ver-fake-"));
	const bin = path.join(dir, "agy");
	fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s' ${JSON.stringify(output)}\n`, {
		mode: 0o755,
	});
	return bin;
}

// --- parseAgyVersionTriple ---------------------------------------------------

test("parseAgyVersionTriple: bare, prefixed, banner, missing", () => {
	assert.equal(parseAgyVersionTriple("1.2.10"), "1.2.10");
	assert.equal(parseAgyVersionTriple("agy_acp_server_1.1.1"), "1.1.1");
	assert.equal(parseAgyVersionTriple("agy version 1.1.22 (build abc)"), "1.1.22");
	assert.equal(parseAgyVersionTriple("dev"), undefined);
	assert.equal(parseAgyVersionTriple(""), undefined);
	assert.equal(parseAgyVersionTriple("version one.two.three"), undefined);
});

// --- compareVersionTuples ----------------------------------------------------

test("compareVersionTuples: numeric, not lexicographic", () => {
	assert.equal(compareVersionTuples("1.1.22", "1.1.22"), 0);
	assert.equal(compareVersionTuples("1.2.10", "1.1.22"), 1);
	assert.equal(compareVersionTuples("1.1.21", "1.1.22"), -1);
	assert.equal(compareVersionTuples("1.10.0", "1.9.9"), 1);
	assert.equal(compareVersionTuples("2.0.0", "1.99.99"), 1);
});

// --- agyVersionVerdict -------------------------------------------------------

test("agyVersionVerdict: every status, against the ACP floor by default", () => {
	for (const [raw, status, version] of [
		// 1.5.3 is the first agy that ships `agy acp`.
		["1.5.3", "ok", "1.5.3"],
		["1.10.0", "ok", "1.10.0"],
		["1.5.2", "unsupported", "1.5.2"],
		// Development builds never gate, even with an old triple beside the token.
		["dev", "development", "dev"],
		["HEAD-12345", "development", "dev"],
		["development build 1.0.0", "development", "dev"],
		["1.0.0-dev", "development", "dev"],
		["", "invalid", undefined],
		["hello world", "invalid", undefined],
	] as const) {
		const verdict = agyVersionVerdict(raw);
		assert.deepEqual([verdict.status, verdict.version], [status, version], raw);
	}
});

test("agyVersionVerdict: custom floor", () => {
	assert.equal(agyVersionVerdict("1.2.10", "1.3.0").status, "unsupported");
	assert.equal(agyVersionVerdict("1.3.0", "1.3.0").status, "ok");
});

// --- checkAgyCliVersion (fake binaries) --------------------------------------

test("checkAgyCliVersion: classifies what the binary prints", async () => {
	for (const [output, status] of [
		["1.5.17", "ok"],
		["1.2.10", "unsupported"],
		["dev build", "development"],
		["nonsense", "invalid"],
	] as const) {
		assert.equal((await checkAgyCliVersion(makeFakeBinary(output))).status, status, output);
	}
	// macOS is slow to launch a new executable the first time (0.2-0.5s idle).
	// Four in a row passed vitest's 5s default under full-suite load.
}, 30_000);

test("checkAgyCliVersion: unavailable for missing binary", async () => {
	const missing = path.join(os.tmpdir(), `agy-missing-${process.pid}-${Math.random()}`);
	assert.equal((await checkAgyCliVersion(missing)).status, "unavailable");
});

test("checkAgyCliVersion: memoized per binary until reset", async () => {
	resetAgyVersionCache();
	const bin = makeFakeBinary("1.5.17");
	const first = await checkAgyCliVersion(bin);
	const second = await checkAgyCliVersion(bin);
	assert.equal(first, second);
	resetAgyVersionCache();
	const third = await checkAgyCliVersion(bin);
	assert.notEqual(first, third);
	assert.equal(third.status, "ok");
});

// --- describeAgyVersionCheck -------------------------------------------------

test("describeAgyVersionCheck: every status renders", () => {
	assert.equal(describeAgyVersionCheck({ status: "ok", version: "1.2.10", raw: "" }), "1.2.10");
	assert.equal(
		describeAgyVersionCheck({ status: "unsupported", version: "1.0.9", raw: "" }),
		"1.0.9 TOO OLD",
	);
	assert.equal(describeAgyVersionCheck({ status: "development", raw: "" }), "development build");
	assert.equal(describeAgyVersionCheck({ status: "invalid", raw: "" }), "unreadable version output");
	assert.equal(describeAgyVersionCheck({ status: "unavailable", raw: "" }), "could not run --version");
});

test("agyUpdateMessage points at agy update, not at an installer that cannot upgrade", () => {
	const message = agyUpdateMessage("1.5.11", "1.5.3");
	assert.match(message, /1\.5\.11 is too old/);
	assert.match(message, /`agy update`/);
	assert.match(message, /1\.5\.3 or newer/);
	assert.match(message, /cannot upgrade/);
});
