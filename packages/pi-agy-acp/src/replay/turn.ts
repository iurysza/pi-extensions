// Replay bookkeeping. It turns agy's native tool frames into Pi tool-call
// blocks:
//
//   tool_start  -> a toolCall block appears at once (the card shows running)
//   tool_done   -> the recorded result is stored; once every call of the
//                  message has finished, the message ends with toolUse
//   next call   -> Pi "executed" the cards (consumed the recorded results);
//                  the provider re-attaches to the still-running agy turn
//
// Replay never runs a tool: agy already did. The result of every replay id is
// served from ReplayStore, never from a real executor.
//
// Two objects share the work. A ReplayBook lives for one agy turn and
// outlives every pi message in it: it knows which calls were seen, and which
// cards are still open. A ReplayTurn lives for one pi message and decides when
// that message ends. A card that is still running when its message must end
// (a bridge park, or the hold bound below) gets a "still running" result; its
// real result shows up as a follow-up card in whichever message is open when
// the end frame arrives.

import type { AcpToolFrame } from "../acp/events.js";
import {
	isBridgedNativeCall,
	planReplay,
	resultFor,
	unfinishedResult,
	type NativeStart,
	type ReplayJson,
	type ReplayPlan,
	type ReplayToolName,
} from "./map.js";
import type { ReplayAvailability, ReplayStore } from "./store.js";

/** How long finished cards wait for a slower sibling before the message ends
 *  anyway. Pi runs a message's tool calls only when the message ends, so an
 *  unbounded hold would freeze every card behind a long background command. */
export const REPLAY_HOLD_MS = 3000;

/** The pi stream operations replay needs; implemented next to emitToolUse. */
export interface ReplaySink {
	/** Close open text/thinking blocks and append a complete toolCall block
	 *  (toolcall_start + toolcall_end) without ending the message. */
	openCall(id: string, name: ReplayToolName, args: Record<string, ReplayJson>): void;
	/** End the message with stopReason toolUse. */
	park(): void;
}

export interface ReplayDeps {
	store: ReplayStore;
	book: ReplayBook;
	/** Registers a parked id so the next pass re-attaches (ToolRoundTrips.track). */
	track: (id: string, name: string) => void;
	availability: () => ReplayAvailability;
	now?: () => number;
}

export interface NativeStartActivity {
	name: string;
	args: Record<string, unknown>;
	mcpServer?: string;
	toolCallId?: string;
	frame?: AcpToolFrame;
}

export interface NativeEndActivity {
	name: string;
	args?: Record<string, unknown>;
	mcpServer?: string;
	toolCallId?: string;
	output?: string;
	message?: string;
	failed: boolean;
	diff?: { path: string; oldText?: string; newText: string };
	frame?: AcpToolFrame;
}

interface Call {
	/** agy's tool call id; follow-up cards have none. */
	agyId?: string;
	/** The replay id Pi sees. */
	id: string;
	plan: ReplayPlan;
	start: NativeStart;
	/** The card has its final result (or a "still running" placeholder). */
	done: boolean;
	/** done, but only because Pi needed the message to end: the real end
	 *  frame is still to come and will produce a follow-up card. */
	background: boolean;
}

/** State shared by every pi message of one agy turn. */
export class ReplayBook {
	/** Every agy call id seen this turn, replayed or not. */
	readonly seen = new Set<string>();
	/** Ids whose card replay opened. */
	readonly ours = new Set<string>();
	/** Calls whose end frame has not arrived yet, across messages. */
	readonly open = new Map<string, Call>();

	clear(): void {
		this.seen.clear();
		this.ours.clear();
		this.open.clear();
	}
}

export class ReplayTurn {
	#order: Call[] = [];
	#heldSince: number | undefined;
	#parkedIds: string[] = [];

	constructor(
		private readonly deps: ReplayDeps,
		private readonly cwd: string,
	) {}

	#now(): number {
		return (this.deps.now ?? Date.now)();
	}

	/** Replay this started call? False for bridged calls (they already have
	 *  real Pi cards), calls without an id, and when Pi cannot render a card
	 *  at all. A duplicate of a call replay opened is swallowed. */
	start(sink: ReplaySink, a: NativeStartActivity): boolean {
		const book = this.deps.book;
		if (!a.toolCallId) return false;
		if (book.seen.has(a.toolCallId)) return book.ours.has(a.toolCallId);
		// Every id is remembered, replayed or not, so an end frame of a
		// bridged call is never mistaken for a different id of ours.
		book.seen.add(a.toolCallId);
		if (isBridgedNativeCall(a.name, a.mcpServer)) return false;
		const avail = this.deps.availability();
		if (!avail.neutral) return false;
		const start: NativeStart = { name: a.name, args: a.args, frame: a.frame };
		const plan = planReplay(start, this.cwd, avail.builtins);
		const call: Call = { agyId: a.toolCallId, id: this.deps.store.nextId(), plan, start, done: false, background: false };
		book.ours.add(a.toolCallId);
		book.open.set(a.toolCallId, call);
		this.#order.push(call);
		sink.openCall(call.id, plan.toolName, plan.args);
		return true;
	}

	/** Which open call does this end frame belong to? An id replay never saw
	 *  is adopted (a server can finish an approved tool under a new id) only
	 *  when exactly one call is open in the whole turn: with a card in the
	 *  background too, guessing would put the output on the wrong card. */
	#target(a: { toolCallId?: string; name: string; mcpServer?: string }): Call | undefined {
		if (isBridgedNativeCall(a.name, a.mcpServer)) return undefined;
		const book = this.deps.book;
		if (a.toolCallId && book.open.has(a.toolCallId)) return book.open.get(a.toolCallId);
		if (a.toolCallId === undefined || book.seen.has(a.toolCallId)) return undefined;
		return book.open.size === 1 ? [...book.open.values()][0] : undefined;
	}

	owns(a: { toolCallId?: string; name: string; mcpServer?: string }): boolean {
		return this.#target(a) !== undefined;
	}

	/** Record the result. Returns "parked" when it was the last open card of
	 *  this message and the message ended with toolUse. */
	finish(sink: ReplaySink, a: NativeEndActivity): "parked" | "continue" {
		const call = this.#target(a);
		if (!call) return "continue";
		const book = this.deps.book;
		if (call.agyId) book.open.delete(call.agyId);
		const result = resultFor(
			call.plan,
			call.start,
			{
				status: a.failed ? "failed" : "completed",
				output: a.output,
				message: a.message,
				diff: a.diff,
				frame: a.frame,
			},
			this.cwd,
			false,
		);
		if (call.background) {
			// Its card already shows "still running": the real result is a new
			// card in this message, with the same command or query.
			const followUp: Call = { id: this.deps.store.nextId(), plan: call.plan, start: call.start, done: true, background: false };
			this.#order.push(followUp);
			sink.openCall(followUp.id, followUp.plan.toolName, followUp.plan.args);
			this.deps.store.record(followUp.id, followUp.plan, result);
		} else {
			call.done = true;
			this.deps.store.record(call.id, call.plan, result);
		}
		if (this.#unfinished().length > 0) {
			this.#heldSince ??= this.#now();
			return "continue";
		}
		this.#park(sink);
		return "parked";
	}

	/** Milliseconds left of the hold bound, or undefined when no card waits
	 *  for a slower one. */
	holdRemainingMs(): number | undefined {
		if (this.#heldSince === undefined || this.#unfinished().length === 0) return undefined;
		return Math.max(0, REPLAY_HOLD_MS - (this.#now() - this.#heldSince));
	}

	/** The hold bound ran out: end the message now. Cards still running get a
	 *  "still running" result and stay open in the book. */
	releaseHeld(sink: ReplaySink): void {
		this.#background();
		this.#park(sink);
	}

	/** A bridge call parks the turn: give unfinished cards the "still running"
	 *  result so Pi can execute the message. The bridge result continues the
	 *  same turn, so no terminate hint. */
	flush(terminate: false): void;
	/** The agy turn ended. Unfinished cards get a final placeholder, every card
	 *  of this message asks Pi not to call back, and the book is cleared. */
	flush(terminate: true): void;
	flush(terminate: boolean): void {
		if (!terminate) {
			this.#background();
			return;
		}
		for (const call of this.#unfinished()) {
			call.done = true;
			this.deps.store.record(call.id, call.plan, unfinishedResult(call.plan, true));
		}
		for (const call of this.#order) this.deps.store.markTerminate(call.id);
		this.deps.book.clear();
		// A redelivery turn inside the same pi message reuses this object: it
		// must start clean.
		this.#order = [];
		this.#heldSince = undefined;
		this.#parkedIds = [];
	}

	/** Ids of this message's replay calls parked for the next pass. */
	get parkedIds(): readonly string[] {
		return this.#parkedIds;
	}

	get hasCalls(): boolean {
		return this.#order.length > 0;
	}

	#background(): void {
		for (const call of this.#unfinished()) {
			call.done = true;
			call.background = true;
			this.deps.store.record(call.id, call.plan, unfinishedResult(call.plan, false, true));
		}
	}

	#unfinished(): Call[] {
		return this.#order.filter((c) => !c.done);
	}

	#park(sink: ReplaySink): void {
		for (const call of this.#order) {
			this.deps.track(call.id, call.plan.toolName);
			this.#parkedIds.push(call.id);
		}
		sink.park();
	}
}
