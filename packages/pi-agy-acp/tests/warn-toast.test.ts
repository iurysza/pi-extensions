// Warn toasts are an allow list (N12 / FN toast nit): user-facing events toast,
// raw internals never do.

import assert from "node:assert/strict";
import { test } from "vitest";
import { warnToastText } from "../src/warn-toast.js";

test("raw internal warns never toast", () => {
	for (const event of ["turn-end", "mode-apply-failed", "compaction-wait-timeout", "something-new", "agy-native-event"]) {
		assert.equal(warnToastText(event, { reason: "x" }), undefined, event);
	}
});

test("deliberate aborts, connection exits and models-auth never toast", () => {
	for (const event of ["abort:esc", "connection-exited", "models-auth-required"]) {
		assert.equal(warnToastText(event, {}), undefined, event);
	}
});

test("user-facing warns keep their text", () => {
	assert.match(warnToastText("round-trip-fail", { name: "AskClaude", reason: "timeout" })!, /AskClaude \(timeout\)/);
	// The names the ACP driver really logs (acp/driver.ts: "stall", "timeout").
	assert.match(warnToastText("stall", {})!, /stalled/);
	assert.match(warnToastText("timeout", {})!, /timed out/);
	// Process exits never toast: the turn's own error block carries them.
	assert.equal(warnToastText("exit", { code: 1 }), undefined);
	assert.equal(warnToastText("connection-exited", { code: 1 }), undefined);
	assert.match(warnToastText("turn-error", { reason: "boom" })!, /boom/);
	assert.ok(warnToastText("auth-required", {}));
});
