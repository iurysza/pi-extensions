// Recorded results waiting for Pi to "execute" a replay call, plus the
// availability facts the provider needs before it emits one.

import type { ReplayBuiltinName, ReplayPlan, ReplayResult } from "./map.js";
import { AGY_REPLAY_ID_PREFIX } from "./map.js";

interface Recorded {
	toolName: string;
	result: ReplayResult;
}

/** Bound the map so a turn whose cards Pi never executes cannot leak. */
const MAX_RECORDED = 512;

let REPLAY_SEQ = 0;

export class ReplayStore {
	#results = new Map<string, Recorded>();

	/** Fresh replay id; unique across turns in one process. */
	nextId(): string {
		return `${AGY_REPLAY_ID_PREFIX}${Date.now().toString(36)}-${++REPLAY_SEQ}`;
	}

	record(id: string, plan: ReplayPlan, result: ReplayResult): void {
		this.#results.set(id, { toolName: plan.toolName, result });
		while (this.#results.size > MAX_RECORDED) {
			const oldest = this.#results.keys().next().value;
			if (oldest === undefined) break;
			this.#results.delete(oldest);
		}
	}

	/** Ask Pi to stop after the batch that holds this card. Applies to cards
	 *  of the last message of an agy turn, whose results were recorded earlier
	 *  as non-terminating. A consumed card is past help and left alone. */
	markTerminate(id: string): void {
		const item = this.#results.get(id);
		if (item && !item.result.terminate) item.result = { ...item.result, terminate: true };
	}

	has(id: string): boolean {
		return this.#results.has(id);
	}

	/** One-shot: a second consume of the same id finds nothing. */
	consume(id: string): Recorded | undefined {
		const item = this.#results.get(id);
		if (item) this.#results.delete(id);
		return item;
	}

	get size(): number {
		return this.#results.size;
	}
}

/** What Pi can render right now. The provider reads it live per native call,
 *  so a /reload or a tool toggle takes effect on the next call. */
export interface ReplayAvailability {
	/** The neutral `agy` card tool is registered and active. */
	neutral: boolean;
	/** Pi built-in cards a host owns and that are active. */
	builtins: ReadonlySet<ReplayBuiltinName>;
}

export const NO_REPLAY: ReplayAvailability = { neutral: false, builtins: new Set() };
