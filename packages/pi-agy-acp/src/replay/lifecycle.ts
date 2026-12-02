// When parked replay state must go. A replay park ends a pi message while
// agy keeps working, and the turn can settle before Pi calls back, so ids and
// the retained handle outlive the turn end. They are dropped when nothing can
// continue them: an aborted turn, the end of Pi's agent loop, and a
// compaction that closed the turn.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ToolRoundTrips } from "../provider.js";
import type { AgyReplay } from "./register.js";

export interface ReplayLifecycle {
	/** Forget parked replay ids and the retained handle. */
	dropState(): void;
	/** The agy turn settled: fail its parks, keep replay ids unless it aborted. */
	turnEnded(outcome: { aborted?: boolean }, failReason: string): void;
}

export function installReplayLifecycle(
	pi: Pick<ExtensionAPI, "on">,
	replay: Pick<AgyReplay, "release">,
	roundTrips: Pick<ToolRoundTrips, "failAll" | "dropReplay">,
): ReplayLifecycle {
	const dropState = (): void => {
		replay.release();
		roundTrips.dropReplay();
	};
	// The agent loop is over: no continuation can arrive.
	pi.on("agent_end", () => dropState());
	return {
		dropState,
		turnEnded(outcome, failReason) {
			roundTrips.failAll(failReason, { keepReplay: !outcome.aborted });
			if (outcome.aborted) dropState();
		},
	};
}
