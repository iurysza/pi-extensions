// Warn toasts are an allow list (N12 / FN toast nit): user-facing events toast,
// raw internals never do.

import assert from "node:assert/strict";
import { test } from "vitest";
import { warnToastText } from "../src/warn-toast.js";

test("raw internals, deliberate aborts and process exits never toast", () => {
	for (const event of [
		"turn-end", "mode-apply-failed", "compaction-wait-timeout", "something-new", "agy-native-event",
		"abort:esc", "models-auth-required",
		// Process exits: the turn's own error block carries them.
		"exit", "connection-exited",
	]) {
		assert.equal(warnToastText(event, { reason: "x", code: 1 }), undefined, event);
	}
});

test("user-facing warns keep their text", () => {
	assert.match(warnToastText("round-trip-fail", { name: "AskClaude", reason: "timeout" })!, /AskClaude \(timeout\)/);
	// The names the ACP driver really logs (acp/driver.ts: "stall", "timeout").
	assert.match(warnToastText("stall", {})!, /stalled/);
	assert.match(warnToastText("timeout", {})!, /timed out/);
	assert.match(warnToastText("turn-error", { reason: "boom" })!, /boom/);
	assert.match(warnToastText("auth-required", {})!, /sign/i);
});
