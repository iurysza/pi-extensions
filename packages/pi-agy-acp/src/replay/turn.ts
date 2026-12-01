// Per-message replay bookkeeping. One ReplayTurn lives for one pi assistant
// message (one provider call). It turns agy's native tool frames into Pi
// tool-call blocks:
//
//   tool_start  -> a toolCall block appears at once (the card shows running)
//   tool_done   -> the recorded result is stored; once every call of the
//                  message has finished, the message ends with toolUse
//   next call   -> Pi "executed" the cards (consumed the recorded results);
//                  the provider re-attaches to the still-running agy turn
//
// Replay never runs a tool: agy already did. The result of every replay id is
// served from ReplayStore, never from a real executor.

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
	/** Registers a parked id so the next pass re-attaches (ToolRoundTrips.track). */
	track: (id: string, name: string) => void;
	availability: () => ReplayAvailability;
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

interface OpenCall {
	id: string;
	plan: ReplayPlan;
	start: NativeStart;
	done: boolean;
}

export class ReplayTurn {
	#open = new Map<string, OpenCall>();
	#seen = new Set<string>();
	#order: OpenCall[] = [];

	constructor(
		private readonly deps: ReplayDeps,
		private readonly cwd: string,
	) {}

	/** Replay this started call? False for bridged calls (they already have
	 *  real Pi cards), calls without an id, duplicates, and when Pi cannot
	 *  render a card at all. */
	start(sink: ReplaySink, a: NativeStartActivity): boolean {
		if (!a.toolCallId) return false;
		// Duplicate frame (agy can resend a tool_call): swallow it when the
		// first one was ours, leave it alone otherwise.
		if (this.#seen.has(a.toolCallId)) return this.#open.has(a.toolCallId);
		// Every id is remembered, replayed or not, so an end frame of a
		// bridged call is never mistaken for a different id of ours.
		this.#seen.add(a.toolCallId);
		if (isBridgedNativeCall(a.name, a.mcpServer)) return false;
		const avail = this.deps.availability();
		if (!avail.neutral) return false;
		const start: NativeStart = { name: a.name, args: a.args, frame: a.frame };
		const plan = planReplay(start, this.cwd, avail.builtins);
		const call: OpenCall = { id: this.deps.store.nextId(), plan, start, done: false };
		this.#open.set(a.toolCallId, call);
		this.#order.push(call);
		sink.openCall(call.id, plan.toolName, plan.args);
		return true;
	}

	/** Does this end frame belong to a call replay opened? A server that
	 *  finishes an approved tool under a different id is adopted only when
	 *  exactly one call is open (same rule as the driver's own pairing). */
	owns(a: { toolCallId?: string; name: string; mcpServer?: string }): boolean {
		if (isBridgedNativeCall(a.name, a.mcpServer)) return false;
		if (a.toolCallId && this.#open.has(a.toolCallId)) return true;
		return a.toolCallId !== undefined && !this.#seen.has(a.toolCallId) && this.#unfinished().length === 1;
	}

	/** Record the result. Returns "parked" when it was the last open call and
	 *  the message ended with toolUse. */
	finish(sink: ReplaySink, a: NativeEndActivity): "parked" | "continue" {
		const call = a.toolCallId && this.#open.has(a.toolCallId) ? this.#open.get(a.toolCallId) : this.#unfinished()[0];
		if (!call || call.done) return "continue";
		call.done = true;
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
		this.deps.store.record(call.id, call.plan, result);
		if (this.#unfinished().length > 0) return "continue";
		this.#park(sink);
		return "parked";
	}

	/** Give every unfinished call a placeholder result so Pi can execute the
	 *  message. `terminate` ends Pi's loop after the batch: right at the end
	 *  of an agy turn, where no continuation will come. A park for a bridge
	 *  call passes false: its result continues the same turn. */
	flush(terminate: boolean): void {
		for (const call of this.#unfinished()) {
			call.done = true;
			this.deps.store.record(call.id, call.plan, unfinishedResult(call.plan, terminate));
		}
	}

	/** Ids of this message's replay calls, for the parked round-trip set. */
	get ids(): string[] {
		return this.#order.map((c) => c.id);
	}

	get hasCalls(): boolean {
		return this.#order.length > 0;
	}

	#unfinished(): OpenCall[] {
		return this.#order.filter((c) => !c.done);
	}

	#park(sink: ReplaySink): void {
		for (const call of this.#order) this.deps.track(call.id, call.plan.toolName);
		sink.park();
	}
}
