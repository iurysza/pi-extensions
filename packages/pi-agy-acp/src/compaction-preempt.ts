// Compaction preempt (#33): closes the pi-blocked parked agy turn so the
// compaction summarizer can dispatch instead of queueing behind it forever.
// Tombstoned parks keep late delivery after the rotation; escalated calls
// are spared (agy holds their poll handle, the turn is not blocked on pi).

import type { TurnDriver } from "./driver-types.js";
import type { ToolRoundTrips } from "./provider.js";
import { isAgyReplayId } from "./replay/map.js";

/** close() cause recorded in the recycle stats and the settled outcome
 *  error, so a preempted turn is identifiable in the file log. */
export const COMPACTION_PREEMPT_CAUSE = "compaction";

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
/** How long compaction waits for a live turn whose only parks are replay
 *  cards. Long enough for a normal native step; a stuck turn is closed. */
const DEFAULT_SETTLE_TIMEOUT_MS = 60_000;

export interface PreemptOpts {
	/** Bounds driver.close(): a stuck child teardown must not stall pi's
	 *  compaction flow, which awaits this handler. */
	closeTimeoutMs?: number;
	/** Bounds the wait for a live turn that is parked on replay cards only. */
	settleTimeoutMs?: number;
	log?: (msg: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

/** True when the active turn is waiting on pi: any pending park that is not
 *  an escalated bridge call (approvals and native rt round-trips included -
 *  all of them settle only via a pi toolResult). Replay cards do not count:
 *  they are display-only records and agy keeps working while pi shows them. */
export function turnBlockedOnPi(roundTrips: ToolRoundTrips): boolean {
	return roundTrips.pendingIds.some((id) => !isAgyReplayId(id) && !roundTrips.poll(id));
}

/** True when replay cards are the only thing parked (agy is still working). */
function parkedOnReplayOnly(roundTrips: ToolRoundTrips): boolean {
	return roundTrips.pendingIds.some((id) => isAgyReplayId(id)) && !turnBlockedOnPi(roundTrips);
}

/** Close the pi-blocked parked turn so the compaction summarizer can
 *  dispatch. Returns false when there is nothing to preempt (no active
 *  turn, or every pending park is escalated). The existing onTurnEnd hook
 *  denies approval parks and moves bridge parks to tombstones; late
 *  delivery re-prompts agy with the results after the rotation. */
export async function preemptParkedTurnForCompaction(
	driver: TurnDriver,
	roundTrips: ToolRoundTrips,
	opts: PreemptOpts = {},
): Promise<boolean> {
	const live = driver.activeHandle;
	if (!live) return false;
	const log = opts.log;
	if (!turnBlockedOnPi(roundTrips)) {
		if (!parkedOnReplayOnly(roundTrips)) return false;
		// agy is mid-work and only showing cards: killing it would discard the
		// running command. Wait (bounded) for the turn to settle; the replay
		// continuation or the next pass then consumes the cards.
		const settleMs = opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
		let waitTimer: ReturnType<typeof setTimeout> | undefined;
		const waited = await Promise.race([
			live.outcome.then(() => "settled" as const, () => "settled" as const),
			new Promise<"timeout">((resolve) => {
				waitTimer = setTimeout(() => resolve("timeout"), settleMs);
				waitTimer.unref?.();
			}),
		]);
		if (waitTimer) clearTimeout(waitTimer);
		if (waited === "settled") {
			log?.("compaction-waited-for-turn", { settleMs }, "info");
			return false;
		}
		log?.("compaction-wait-timeout", { settleMs }, "warn");
	}
	const closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
	// Both engines settle the active turn inside close("recycle") and stay
	// usable for the summarizer's fresh dispatch. The race bounds a hung
	// child teardown: compaction must proceed even if close cannot finish.
	const closed = driver
		.close("recycle", COMPACTION_PREEMPT_CAUSE)
		.then(
			() => true,
			(err: unknown) => {
				log?.(
					"compaction-preempt-close-error",
					{ error: err instanceof Error ? err.message : String(err) },
					"warn",
				);
				return true;
			},
		);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), closeTimeoutMs);
	});
	const result = await Promise.race([closed, timedOut]);
	if (timer) clearTimeout(timer);
	if (result === "timeout") {
		log?.("compaction-preempt-close-timeout", { closeTimeoutMs }, "warn");
	}
	log?.("compaction-preempt", { cause: COMPACTION_PREEMPT_CAUSE }, "info");
	return true;
}
