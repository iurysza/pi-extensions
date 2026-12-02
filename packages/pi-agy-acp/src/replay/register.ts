// Pi-side wiring for the native tool replay: the neutral `agy` card tool, the
// consume protocol the pi-ext tidy host speaks for built-in cards, and the
// guards that keep a replay id from ever reaching a real executor.
//
// Built-in cards (`read`, `bash`, `edit`, `write`) belong to the pi-ext tidy
// host. It announces which names it owns, then asks us for the recorded result
// of each `agy-replay-*` id before it would run the real tool. Without that
// host, replay falls back to the neutral `agy` card only.

import { GATE_SHADOW_NAMES, gateShadowsNotOwned } from "../approval-gate.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AGY_REPLAY_TOOL_NAME, isAgyReplayId, type ReplayBuiltinName } from "./map.js";
import { TurnRetention, type PeekableHandle } from "./peek.js";
import { NO_REPLAY, ReplayStore, type ReplayAvailability } from "./store.js";
import { ReplayBook } from "./turn.js";

// Same wire protocol as the Cursor replay producer; pi-ext brokers both.
const PROTOCOL_VERSION = 1 as const;
export const REPLAY_HOST_READY = "@iurysza/pi-ext/cursor-replay/ready/v1";
export const REPLAY_PRODUCER_REGISTER = "@iurysza/pi-ext/cursor-replay/register/v1";
export const REPLAY_CONSUME = "@iurysza/pi-ext/cursor-replay/consume/v1";

const BUILTINS: readonly ReplayBuiltinName[] = ["read", "bash", "edit", "write"];
const isBuiltin = (name: string): name is ReplayBuiltinName => (BUILTINS as readonly string[]).includes(name);

/** Pi providers agy models register under (see registerProvider("agy")). */
const AGY_PROVIDER = "agy";

export interface AgyReplay {
	store: ReplayStore;
	/** Per-turn state shared by the pi messages of one agy turn. */
	book: ReplayBook;
	availability(): ReplayAvailability;
	/** A replay park ended a pi message while agy keeps working. Keep the
	 *  turn's handle so the continuation can still read what agy sends, even
	 *  when the turn settles before Pi calls back. */
	retain(ids: readonly string[], peek: PeekableHandle): void;
	/** True when a retained handle waits for one of these parked ids. */
	holds(ids: readonly string[]): boolean;
	/** The continuation: the retained handle when one of `ids` was parked. */
	reclaim(ids: readonly string[]): PeekableHandle | undefined;
	/** The agy turn is over (or a fresh one starts): drop turn state. */
	release(): void;
}

interface ConsumeRequest {
	protocolVersion: number;
	toolCallId: string;
	toolName: string;
	accept(delivery: unknown): void;
}

function parseConsume(data: unknown): ConsumeRequest | undefined {
	if (!data || typeof data !== "object") return undefined;
	const r = data as Partial<ConsumeRequest>;
	if (r.protocolVersion !== PROTOCOL_VERSION || typeof r.toolCallId !== "string" || typeof r.toolName !== "string" || typeof r.accept !== "function") {
		return undefined;
	}
	return r as ConsumeRequest;
}

export function registerAgyReplay(pi: ExtensionAPI): AgyReplay {
	const store = new ReplayStore();
	const book = new ReplayBook();
	const hostNames = new Set<string>();
	const retention = new TurnRetention();

	/** Built-ins whose active definition is the approval gate's shadow (its
	 *  schema carries GATE_MARKER). A host card cannot serve them: the shadow
	 *  refuses replay ids, so they replay as neutral `agy` cards instead. */
	const gateOwned = (): ReadonlySet<string> => {
		try {
			const owned = new Set<string>(GATE_SHADOW_NAMES);
			for (const name of gateShadowsNotOwned(pi.getAllTools())) owned.delete(name);
			return owned;
		} catch {
			return new Set();
		}
	};

	const active = (): ReadonlySet<string> | undefined => {
		try {
			return new Set(pi.getActiveTools());
		} catch {
			return undefined; // stale handle after /reload: replay is off, not broken
		}
	};

	// Event bus listeners are process-wide: drop them with the session, and
	// take them up again if the same instance starts another session.
	let disposers: Array<() => void> = [];
	const subscribe = (): void => {
		if (disposers.length > 0) return;
		disposers = [
			pi.events.on(REPLAY_HOST_READY, onHostReady),
			pi.events.on(REPLAY_CONSUME, onConsume),
		];
	};
	const unsubscribe = (): void => {
		for (const dispose of disposers) dispose();
		disposers = [];
	};

	const onHostReady = (data: unknown): void => {
		const ready = data as { protocolVersion?: unknown; toolNames?: unknown } | null;
		if (!ready || ready.protocolVersion !== PROTOCOL_VERSION || !Array.isArray(ready.toolNames)) return;
		hostNames.clear();
		for (const n of ready.toolNames) if (typeof n === "string" && isBuiltin(n)) hostNames.add(n);
	};

	const onConsume = (data: unknown): void => {
		const req = parseConsume(data);
		if (!req || !isAgyReplayId(req.toolCallId) || !isBuiltin(req.toolName)) return;
		const item = store.consume(req.toolCallId);
		if (!item) return;
		const mismatch = item.toolName !== req.toolName;
		req.accept({
			protocolVersion: PROTOCOL_VERSION,
			toolCallId: req.toolCallId,
			toolName: req.toolName,
			isError: mismatch || item.result.isError,
			result: mismatch
				? { content: [{ type: "text", text: `Recorded agy replay expected ${req.toolName} but contained ${item.toolName}.` }] }
				: { content: item.result.content, details: item.result.details, terminate: item.result.terminate },
		});
	};
	subscribe();

	// Neutral card for everything Pi has no built-in for (web search, todos,
	// MCP calls, unknown tools). Replay only: it serves a recorded result and
	// never executes work.
	pi.registerTool({
		name: AGY_REPLAY_TOOL_NAME,
		label: "agy activity",
		description: "Display recorded agy native tool activity. Replay only: it returns a recorded result and never executes work.",
		parameters: Type.Object({}, { additionalProperties: true }),
		async execute(toolCallId: string) {
			const item = store.consume(toolCallId);
			if (!item) throw new Error("No recorded agy activity result was available. This replay-only tool does not execute work.");
			// A failed card is a result, not a throw: a throw would drop `terminate`
			// and Pi would call back after the last message of a finished turn.
			return {
				content: item.result.content,
				details: item.result.details,
				terminate: item.result.terminate,
				...(item.result.isError ? { isError: true } : {}),
			};
		},
	});

	// Safety net: a replay id may only reach a built-in when the tidy host
	// serves its recorded result. Otherwise Pi would run the REAL tool (a
	// second edit, a second shell command).
	pi.on("tool_call", (event) => {
		if (!isAgyReplayId(event.toolCallId) || event.toolName === AGY_REPLAY_TOOL_NAME) return undefined;
		if (hostNames.has(event.toolName) && !gateOwned().has(event.toolName) && store.has(event.toolCallId)) return undefined;
		return { block: true, reason: `agy replay call ${event.toolName} has no recorded result; the real tool was not run.` };
	});

	// The `agy` tool must exist in the active set only while an agy model is
	// selected: Pi would otherwise offer it to every other model.
	const syncActive = (model: { provider?: string } | undefined): void => {
		const now = active();
		if (!now) return;
		const want = model?.provider === AGY_PROVIDER;
		try {
			if (want && !now.has(AGY_REPLAY_TOOL_NAME)) pi.setActiveTools([...now, AGY_REPLAY_TOOL_NAME]);
			else if (!want && now.has(AGY_REPLAY_TOOL_NAME)) pi.setActiveTools([...now].filter((n) => n !== AGY_REPLAY_TOOL_NAME));
		} catch {
			/* stale handle: next lifecycle event retries */
		}
	};

	pi.on("session_start", (_event, ctx) => {
		subscribe();
		pi.events.emit(REPLAY_PRODUCER_REGISTER, { protocolVersion: PROTOCOL_VERSION, producer: "@iurysza/pi-agy-acp" });
		syncActive(ctx.model);
	});
	pi.on("model_select", (event) => syncActive(event.model));
	pi.on("before_agent_start", (_event, ctx) => {
		syncActive(ctx.model);
		return undefined;
	});
	pi.on("session_shutdown", () => {
		unsubscribe();
		hostNames.clear();
		retention.clear();
		book.clear();
	});

	return {
		store,
		book,
		retain: (ids, peek) => retention.retain(ids, peek),
		reclaim: (ids) => retention.reclaim(ids),
		holds: (ids) => retention.holds(ids),
		release() {
			retention.clear();
			book.clear();
		},
		availability(): ReplayAvailability {
			const now = active();
			if (!now) return NO_REPLAY;
			const gate = gateOwned();
			return {
				neutral: now.has(AGY_REPLAY_TOOL_NAME),
				builtins: new Set(BUILTINS.filter((n) => hostNames.has(n) && now.has(n) && !gate.has(n))),
			};
		},
	};
}
