// G3: Esc during a bridged pi tool is routine. The park fails with a reason the
// toast path recognises as routine, so the user sees only "Operation aborted".

import assert from "node:assert/strict";
import { test } from "vitest";
import { FAIL_REASON_ABORTED, FAIL_REASON_DISCONNECTED, isRoutineParkReason } from "../src/park-reasons.js";
import { ToolRoundTrips } from "../src/provider.js";
import type { TurnDriver } from "../src/driver-types.js";

function parkAndAbort(turnAborted: boolean) {
	const driver = {
		turnAborted,
		activeHandle: { id: "t", outcome: new Promise(() => {}), next: async () => null, pushExternal: () => {} },
		kickIdle: () => {},
	} as unknown as TurnDriver;
	return driver;
}

test("a parked call whose turn is aborted fails with the routine abort reason", async () => {
	const driver = parkAndAbort(true);
	const logged: Array<{ event: string; data: unknown }> = [];
	const rt = new ToolRoundTrips(driver, (event, data) => logged.push({ event, data }), { escalateAfterMs: 0 });
	const ctrl = new AbortController();
	const parked = rt.onToolCall("c1", "bash", {}, ctrl.signal).then(
		() => "resolved",
		(e: Error) => e.message,
	);
	ctrl.abort();
	assert.equal(await parked, FAIL_REASON_ABORTED);
	const fail = logged.find((l) => l.event === "round-trip-fail");
	assert.ok(fail, "the failure is logged");
	assert.equal(isRoutineParkReason(String((fail!.data as { reason: string }).reason)), true);
});

test("agy dropping the request while the turn is NOT aborted still warns", async () => {
	const driver = parkAndAbort(false);
	const logged: Array<{ event: string; data: unknown }> = [];
	const rt = new ToolRoundTrips(driver, (event, data) => logged.push({ event, data }), { escalateAfterMs: 0 });
	const ctrl = new AbortController();
	const parked = rt.onToolCall("c2", "bash", {}, ctrl.signal).then(
		() => "resolved",
		(e: Error) => e.message,
	);
	ctrl.abort();
	assert.equal(await parked, FAIL_REASON_DISCONNECTED);
	assert.equal(isRoutineParkReason(FAIL_REASON_DISCONNECTED), false);
});

test("real failures are not routine", () => {
	assert.equal(isRoutineParkReason("pi tool round-trip timed out after 600s"), false);
	assert.equal(isRoutineParkReason("no active antigravity turn; the pi tool bridge only works"), false);
	assert.equal(isRoutineParkReason(FAIL_REASON_ABORTED), true);
});
