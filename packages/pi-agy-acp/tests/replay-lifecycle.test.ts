// When parked replay state is dropped: aborted turn ends, agent_end, and the
// compaction preempt (main.ts calls dropState after it). A settled turn that
// did not abort keeps its replay ids so a slow hook can still continue it.

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { ToolRoundTrips } from "../src/provider.js";
import { installReplayLifecycle } from "../src/replay/lifecycle.js";
import type { TurnDriver } from "../src/driver-types.js";

function setup() {
	const handlers: Record<string, Array<() => void>> = {};
	const pi = { on: (name: string, h: () => void) => void (handlers[name] ??= []).push(h) } as never;
	const rt = new ToolRoundTrips({ activeHandle: null, reentry: () => null } as unknown as TurnDriver);
	let releases = 0;
	const life = installReplayLifecycle(pi, { release: () => void (releases += 1) }, rt);
	rt.track("agy-replay-a-1", "bash");
	rt.track("bridge-1", "read");
	return { handlers, rt, life, get releases() { return releases; } };
}

describe("replay lifecycle", () => {
	test("a turn that ends OK keeps replay ids for a late continuation", () => {
		const t = setup();
		t.life.turnEnded({ aborted: false }, "turn ended");
		assert.ok(t.rt.pendingIds.includes("agy-replay-a-1"));
		assert.equal(t.releases, 0);
	});

	test("a turn that ends aborted drops replay ids and the retained handle", () => {
		const t = setup();
		t.life.turnEnded({ aborted: true }, "turn ended");
		assert.equal(t.rt.pendingIds.includes("agy-replay-a-1"), false);
		assert.equal(t.releases, 1);
	});

	test("agent_end drops replay ids and the retained handle", () => {
		const t = setup();
		assert.equal(t.handlers["agent_end"]?.length, 1);
		t.handlers["agent_end"]![0]!();
		assert.equal(t.rt.pendingIds.includes("agy-replay-a-1"), false);
		assert.equal(t.releases, 1);
	});

	test("dropState (compaction preempt) drops replay ids only, not bridge parks", () => {
		const t = setup();
		t.life.dropState();
		assert.equal(t.rt.pendingIds.includes("agy-replay-a-1"), false);
		assert.equal(t.releases, 1);
	});
});
