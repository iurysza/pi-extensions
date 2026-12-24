// A bridged pi tool that runs far past agy's hard ~180s MCP tools/call
// deadline (probed 2026-11-26: not configurable). No single HTTP request may
// stay open that long: the call is acked with a poll handle after ~20s and
// the result is fetched through bridge_poll_result, whose own wait stays
// under the deadline. Virtual time, so a 10-minute tool runs in milliseconds.

import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
	DELEGATION_ESCALATE_MS,
	ESCALATE_AFTER_MS,
	POLL_HANDOFF_AFTER,
	POLL_WAIT_MS,
	ToolRoundTrips,
	answerPoll,
	type BridgeEscalation,
} from "../src/provider.js";
import type { TurnDriver } from "../src/driver-types.js";

afterEach(() => vi.useRealTimers());

const MCP_DEADLINE_MS = 180_000;

class LiveDriver {
	get activeHandle() {
		return { id: "t", outcome: new Promise(() => {}), next: async () => null, pushExternal: () => {} };
	}
	kickIdle(): void {}
	reentry() {
		return null;
	}
}

test("no single bridge HTTP request can reach agy's 180s deadline", () => {
	assert.ok(ESCALATE_AFTER_MS < MCP_DEADLINE_MS / 2);
	assert.ok(DELEGATION_ESCALATE_MS < MCP_DEADLINE_MS, "delegation tools ack before the deadline");
	assert.ok(POLL_WAIT_MS < MCP_DEADLINE_MS, "a poll holds its request open for less than the deadline");
});

test("a 400s tool: acked at the escalation window, every request stays under 180s, the result lands via polls", async () => {
	vi.useFakeTimers();
	const rt = new ToolRoundTrips(new LiveDriver() as unknown as TurnDriver, undefined, {
		escalateAfterMs: ESCALATE_AFTER_MS,
	});
	const longest: { ms: number } = { ms: 0 };
	const t0 = Date.now();

	// tools/call: the HTTP request returns when the escalation fires.
	const call = rt.onToolCall("long-1", "bash", { command: "sleep 400" }, new AbortController().signal);
	await vi.advanceTimersByTimeAsync(ESCALATE_AFTER_MS);
	const ack = (await call) as BridgeEscalation;
	assert.equal(ack.escalated, true);
	longest.ms = Math.max(longest.ms, Date.now() - t0);

	// The pi tool finishes at t=400s of virtual time.
	setTimeout(() => rt.resolve("long-1", "done after 400s", false), 400_000 - ESCALATE_AFTER_MS);

	// The model polls until it gets the result. Each poll is its own request.
	let text = "";
	let polls = 0;
	while (polls < 20) {
		polls += 1;
		const start = Date.now();
		const p = answerPoll(rt, "long-1", new AbortController().signal);
		await vi.advanceTimersByTimeAsync(POLL_WAIT_MS);
		const res = await p;
		longest.ms = Math.max(longest.ms, Date.now() - start);
		text = res.content.map((c) => ("text" in c ? c.text : "")).join("");
		if (text.includes("done after 400s")) break;
		assert.match(text, /STILL RUNNING/i);
	}
	assert.match(text, /done after 400s/);
	assert.ok(longest.ms < MCP_DEADLINE_MS, `longest single request ${longest.ms}ms`);
	assert.ok(Date.now() - t0 >= 400_000, "the tool really ran past the 180s wall");
	// After POLL_HANDOFF_AFTER still-running answers the poll tells the model to
	// end its turn; the result is then redelivered, so polls stay few.
	assert.ok(polls <= POLL_HANDOFF_AFTER + 2, `polls=${polls}`);
});

test("a tool that outlives its polls is still delivered: the result stays claimable", async () => {
	vi.useFakeTimers();
	const rt = new ToolRoundTrips(new LiveDriver() as unknown as TurnDriver, undefined, { escalateAfterMs: ESCALATE_AFTER_MS });
	const call = rt.onToolCall("long-2", "bash", {}, new AbortController().signal);
	await vi.advanceTimersByTimeAsync(ESCALATE_AFTER_MS);
	await call;
	for (let i = 0; i <= POLL_HANDOFF_AFTER; i++) {
		const p = answerPoll(rt, "long-2", new AbortController().signal);
		await vi.advanceTimersByTimeAsync(POLL_WAIT_MS);
		await p;
	}
	// The pi tool finishes after the handoff: nothing was marked delivered.
	rt.resolve("long-2", "late result", false);
	const view = rt.poll("long-2");
	assert.equal(view?.state, "done");
	assert.equal(view?.delivered ?? false, false);
});
