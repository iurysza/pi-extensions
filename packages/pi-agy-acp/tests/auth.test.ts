import assert from "node:assert/strict";
import { test } from "vitest";
import {
	ACP_AUTH_REQUIRED_CODE,
	AGY_SIGN_IN_INSTRUCTION,
	AgyAuthRequiredError,
	AuthNoticeGate,
	formatAgyAuthError,
	isAgyAuthError,
	toAgyAuthError,
} from "../src/auth.js";
import { AGY_1_5_21_AUTH_REQUIRED_ERROR } from "./fixtures/agy-1.5.21-acp.js";

test("isAgyAuthError detects the real agy 1.5.21 -32000 Authentication required shape", () => {
	assert.equal(isAgyAuthError(AGY_1_5_21_AUTH_REQUIRED_ERROR), true);
	assert.equal(isAgyAuthError(AGY_1_5_21_AUTH_REQUIRED_ERROR.error), true);
	assert.equal(isAgyAuthError(new AgyAuthRequiredError()), true);
	assert.equal(
		isAgyAuthError({ code: ACP_AUTH_REQUIRED_CODE, message: "Authentication required", data: { message: "sign in" } }),
		true,
	);
});

test("isAgyAuthError ignores -32000 unknown session errors and unrelated errors", () => {
	assert.equal(isAgyAuthError({ code: -32000, message: "unknown session" }), false);
	assert.equal(isAgyAuthError({ code: -32000, message: "Session not found" }), false);
	assert.equal(isAgyAuthError({ code: -32603, message: "Internal error" }), false);
	assert.equal(isAgyAuthError(new Error("network timeout")), false);
	assert.equal(isAgyAuthError(null), false);
});

test("toAgyAuthError converts captured auth error into one clear sign-in instruction", () => {
	const err = toAgyAuthError(AGY_1_5_21_AUTH_REQUIRED_ERROR.error, "session/new");
	assert.ok(err instanceof AgyAuthRequiredError);
	assert.equal(err.code, -32000);
	assert.equal(err.method, "session/new");
	assert.match(err.message, /agy/);
	assert.match(err.message, /sign-in/i);
	assert.equal(formatAgyAuthError(err), AGY_SIGN_IN_INSTRUCTION);
	assert.equal(toAgyAuthError({ code: -32000, message: "unknown session" }, "session/load"), null);
});

test("AuthNoticeGate notifies once until reset, and does not latch when notify returns false (N3)", () => {
	const gate = new AuthNoticeGate();
	const seen: string[] = [];

	// Before UI mounts (returns false): must not latch.
	assert.equal(gate.report(AGY_SIGN_IN_INSTRUCTION, () => false), false);
	assert.equal(gate.reported, false);

	// Once UI mounts (delivers): latches and dedupes subsequent reports.
	assert.equal(gate.report(AGY_SIGN_IN_INSTRUCTION, (m) => { seen.push(m); return true; }), true);
	assert.equal(gate.report(AGY_SIGN_IN_INSTRUCTION, (m) => seen.push(m)), false);
	assert.equal(seen.length, 1);
	assert.equal(gate.reported, true);

	gate.reset();
	assert.equal(gate.reported, false);
	assert.equal(gate.report(AGY_SIGN_IN_INSTRUCTION, (m) => seen.push(m)), true);
	assert.equal(seen.length, 2);
});
