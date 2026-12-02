// ReplayTurn bookkeeping in isolation: a flushed turn starts clean (M3).

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { ReplayBook, ReplayTurn, type ReplaySink } from "../src/replay/turn.js";
import { ReplayStore } from "../src/replay/store.js";
import { loadPair } from "./helpers/native-frames.js";

function setup() {
	const store = new ReplayStore();
	const tracked: string[] = [];
	const opened: string[] = [];
	let parks = 0;
	const sink: ReplaySink = {
		openCall: (id) => void opened.push(id),
		park: () => void (parks += 1),
	};
	const turn = new ReplayTurn(
		{
			store,
			book: new ReplayBook(),
			track: (id) => void tracked.push(id),
			availability: () => ({ neutral: true, builtins: new Set(["read", "bash", "edit", "write"]) }),
		},
		"/work",
	);
	const start = (name: string) => {
		const { start: s } = loadPair(name);
		return turn.start(sink, { name: s.name, args: s.args, toolCallId: s.toolCallId, frame: s.frame });
	};
	const finish = (name: string) => {
		const { start: s, end } = loadPair(name);
		return turn.finish(sink, { name: s.name, args: s.args, toolCallId: end.toolCallId, output: end.output, failed: end.failed, message: end.message, frame: end.frame });
	};
	return { turn, store, tracked, opened, sink, start, finish, get parks() { return parks; } };
}

describe("ReplayTurn", () => {
	test("M3: flush(true) leaves a clean turn for a redelivery run inside the same message", () => {
		const t = setup();
		t.start("run_command.ok"); // never finishes: the turn ends first
		t.turn.flush(true);
		assert.equal(t.turn.hasCalls, false);
		assert.deepEqual([...t.turn.parkedIds], []);
		assert.equal(t.turn.holdRemainingMs(), undefined);

		// The redelivery turn runs its own call and parks: only its card is tracked.
		t.start("read_file.ok");
		assert.equal(t.finish("read_file.ok"), "parked");
		assert.equal(t.tracked.length, 1, "the terminated card of the first turn is not tracked again");
		assert.equal(t.turn.parkedIds.length, 1);
		assert.notEqual(t.turn.parkedIds[0], t.opened[0]);
	});

	test("M3: a hold timer left by the first turn does not park the redelivery turn early", () => {
		const t = setup();
		t.start("run_command.ok");
		t.start("read_file.ok");
		t.finish("read_file.ok"); // one card done, one open: the hold starts
		assert.notEqual(t.turn.holdRemainingMs(), undefined);
		t.turn.flush(true);
		assert.equal(t.turn.holdRemainingMs(), undefined);
	});
});
