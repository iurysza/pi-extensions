// A turn handle whose next() can give up waiting without losing an event.
//
// The replay hold bound needs "next activity, or park after N ms". Racing a
// bare handle.next() against a timer would leave an abandoned next() that
// later swallows one buffered event. This wrapper keeps the pending read and
// hands it to the next caller, so the same wrapper must follow the turn across
// provider passes (see AgyReplay.retain / reclaim).

import type { DriverActivity, TurnHandle } from "../driver-types.js";

export const HOLD_TIMEOUT: unique symbol = Symbol("replay-hold-timeout");

export class PeekableHandle {
	#pending: Promise<DriverActivity | null> | undefined;
	#failed = false;

	constructor(readonly inner: TurnHandle) {
		// Remember how the turn ended: a retained handle whose turn was killed
		// (a compaction recycle, a crash) has nothing left to continue.
		inner.outcome.then(
			(o) => {
				this.#failed = o.status !== "OK" || o.aborted === true;
			},
			() => {
				this.#failed = true;
			},
		);
	}

	/** True once the turn settled with an error or aborted. */
	get failed(): boolean {
		return this.#failed;
	}

	get outcome(): TurnHandle["outcome"] {
		return this.inner.outcome;
	}

	/** Next activity, or null when the turn is over. */
	next(): Promise<DriverActivity | null> {
		const p = this.#pending ?? this.inner.next();
		this.#pending = undefined;
		return p;
	}

	/** Next activity, null at the end, or HOLD_TIMEOUT after `ms` with nothing.
	 *  On timeout the read stays pending for the next next() or nextWithin(). */
	async nextWithin(ms: number): Promise<DriverActivity | null | typeof HOLD_TIMEOUT> {
		const p = (this.#pending ??= this.inner.next());
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<typeof HOLD_TIMEOUT>((resolve) => {
			timer = setTimeout(() => resolve(HOLD_TIMEOUT), Math.max(0, ms));
		});
		try {
			const winner = await Promise.race([p, timeout]);
			if (winner !== HOLD_TIMEOUT) this.#pending = undefined;
			return winner;
		} finally {
			clearTimeout(timer);
		}
	}
}

/** The one turn whose replay park ended a pi message. At most one agy turn is
 *  live at a time, so one slot is enough. */
export class TurnRetention {
	#held: { ids: Set<string>; peek: PeekableHandle } | undefined;

	retain(ids: readonly string[], peek: PeekableHandle): void {
		this.#held = { ids: new Set(ids), peek };
	}

	/** True when a retained handle waits for one of these ids AND its turn can
	 *  still be continued: one that ended in error or abort (a compaction
	 *  recycle, a crash) has nothing left to read. */
	holds(ids: readonly string[]): boolean {
		const held = this.#held;
		return held !== undefined && !held.peek.failed && ids.some((id) => held.ids.has(id));
	}

	/** The retained handle when one of `ids` was parked; those ids are spent. */
	reclaim(ids: readonly string[]): PeekableHandle | undefined {
		const held = this.#held;
		if (!held || !ids.some((id) => held.ids.has(id))) return undefined;
		for (const id of ids) held.ids.delete(id);
		if (held.ids.size === 0) this.#held = undefined;
		return held.peek;
	}

	clear(): void {
		this.#held = undefined;
	}
}
