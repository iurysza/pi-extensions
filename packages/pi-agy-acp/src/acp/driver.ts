// AcpDriver: the ACP turn engine. Implements the same TurnDriver surface as
// the stream-json driver (see src/driver-types.ts) so provider.ts and
// the G9 round-trip store work unchanged.
//
// Engine differences vs stream-json, all verified live (docs/ACP-PROTOCOL-REFERENCE.md):
//   - no process recycle on profile drift: one server process, sessions
//     selected per turn via session/new / session/load
//   - model and thought_level are separate session/set_config_option calls
//   - config does NOT persist across server restarts: re-applied every turn
//   - session/load replays history as full-text notification pairs BEFORE its
//     response; the connection suppresses updates while loading
//   - session/cancel is a notification; teardown remains the safety net
//   - overall-timer pause uses remaining-budget semantics on G9 parks (never a
//     fresh cap); every park carries its own timeout (BRIDGE_TIMEOUT_MS)
//   - request_permission: skipPermissions turns answer the first allow option
//     synchronously; otherwise an optional human handler (extension dialog)
//     PARKS the request with the turn budget paused; no handler = deny
//     fail-closed. Approvals-mode parity: a permissionPolicy override maps
//     approvals.mode allow to the same synchronous auto path

import { randomUUID } from "node:crypto";
import { isAgyAuthError } from "../auth.js";
import type { UsageEstimate } from "../config.js";
import {
	isAgyEffort,
	parseSessionConfigState,
	planConfigOptionSwitches,
	type AcpConfigOption,
	type AgyEffort,
	type SessionConfigState,
} from "../models.js";
import { AcpConnection, type AcpMcpServer, type AcpPermissionRequest } from "./connection.js";
import type { AcpPermissionHandler } from "./connection.js";
import { JsonRpcTimeoutError } from "./jsonrpc.js";
import { KNOWN_STOP_REASONS, mapStopReason, mapUpdate, TextAccumulator, type AcpEditDiff } from "./events.js";
import { redactText } from "../redact.js";
import { estimateTokens, synthesizeUsage } from "./usage-estimate.js";
import type {
	AgyUsage,
	DriverActivity,
	DriverSnapshot,
	DriverState,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../driver-types.js";

const LIFECYCLE_LIMIT = 24;

export interface AcpDriverOptions {
	/** agy CLI binary. Tests may substitute node with a fake-server script. */
	bin: string | (() => string);
	/** Extra argv (production: ["acp"]; tests: fake-server script). */
	binArgs?: string[] | (() => string[]);
	/** Native agy only: isolate inherited global MCP from other pi sessions. */
	isolateHome?: boolean;
	/** Additional native agy tools to block in the staged home's PreToolUse
	 *  hook (evaluated at connection spawn). */
	extraBlockedNativeTools?: readonly string[] | (() => readonly string[]);
	extraEnv?: Record<string, string>;
	/** Bridge registration for session/new AND session/load. */
	mcpServers?: () => AcpMcpServer[];
	/** Gate B stopgap: how ACP turns synthesize usage while the server sends
	 *  none. A function is resolved per turn (follows live config, like bin).
	 *  Default "estimate". */
	usageEstimate?: UsageEstimate | (() => UsageEstimate);
	/** Human gate for ACP request_permission on non-skip turns. Forwarded to
	 *  the connection; the driver parks the turn budget around each call
	 *  (dialog time does not eat the deadline). */
	onPermissionRequest?: AcpPermissionHandler;
	/** Park budget for one permission dialog (tests shrink it). */
	permissionParkMs?: number;
	/** False when no human can answer a dialog (print mode, RPC without UI).
	 *  request_permission then fails closed at once instead of parking. */
	interactive?: () => boolean;
	/** Standing policy consulted when the turn is not skipPermissions, or
	 *  skipPermissions is overridden by gateActive: "auto" answers the first
	 *  allow option synchronously, "deny" consults the human handler or
	 *  fail-closes. Default deny. */
	permissionPolicy?: () => "auto" | "deny";
	/** True while the approval gate is staged: staged hooks do not stop
	 *  agy's own request_permission path, so skipPermissions must not bypass it. */
	gateActive?: () => boolean;
	/** Timeout in ms for session/new, session/load, set_config_option, and
	 *  session/close. Defaults to AcpConnection's 20000ms. */
	sessionOpTimeoutMs?: number | (() => number);
	/** Advanced: transparently retry session/new once on timeout while the
	 *  connection is still alive. Default false. */
	sessionRetryOnTimeout?: boolean | (() => boolean);
	/** Longest silence tolerated while a native tool card is open (default 30
	 *  min): a build can be quiet for long, a hung agy must still time out. */
	openToolIdleCeilingMs?: number;
	log?: (msg: string, data?: unknown) => void;
}

interface ActiveTurn {
	id: string;
	request: DriverTurnRequest;
	sessionId: string;
	buffer: DriverActivity[];
	wake: (() => void)[];
	closed: boolean;
	resolve: (o: TurnOutcome) => void;
	outcome: Promise<TurnOutcome>;
	response: TextAccumulator;
	/** Usage-synthesis counters: per-delta token sums (estimate mode) and
	 *  delta counts (direct mode). Sums are taken per delta, never over the
	 *  joined text, so a word split across chunks stays two words. */
	textTokens: number;
	thoughtTokens: number;
	textDeltas: number;
	thoughtDeltas: number;
	/** Estimated once, not re-tokenized for every streaming delta. */
	estimatedInputTokens: number;
	/** Native tool_call batches seen this turn: parallel calls in one
	 *  inference collapse to one batch. A batch opens on the first tool_call
	 *  after model output (text/thought) and stays open until the next output
	 *  frame, so interleaved completions cannot split it. Proxies how many
	 *  times the model inferred; feeds the PromptResponse.usage context
	 *  correction (issue #12). */
	toolBatches: number;
	/** True between the first tool_call of an inference and the next model
	 *  output frame. tool-only inferences keep it open and merge into the
	 *  previous batch: the divisor shrinks, the total over-reads (safe). */
	toolBatchOpen: boolean;
	/** Last usage_update occupancy this turn. Authoritative over every
	 *  derived total; native agy 1.5.4 never sends it (probe 2026-11-10). */
	contextUsed: number | undefined;
	sawResult: boolean;
	/** True once the prompt RPC was issued. Abort before this point has
	 *  nothing to cancel: probing would risk a success-as-noop answer from a
	 *  future cancel-capable server stranding the turn in the safety-net
	 *  wait, so the driver tears down instead. */
	promptStarted: boolean;
	aborted: boolean;
	/** session/cancel went out for this turn. Sent once, however many abort
	 *  paths fire. */
	cancelSent: boolean;
	/** Removes the abort listener from request.signal. A long-lived signal
	 *  (one per pi session) must not collect one listener per turn. */
	detachAbort?: () => void;
	abortedBy: "signal" | "timer" | null;
	parks: number;
	/** Wall-clock deadline of the overall timer; null while paused. */
	overallDeadline: number | null;
	overallRemainingMs: number | null;
	overallTimer?: ReturnType<typeof setTimeout>;
	idleTimer?: ReturnType<typeof setTimeout>;
	/** toolCallId → tool name + args + optional native diff (diff rides on
	 *  the pending tool_call frame; updates don't repeat it). */
	toolCalls: Map<string, { name: string; args: Record<string, unknown>; diff?: AcpEditDiff; mcpServer?: string }>;
	/** Issue #18 F4: a native tool failed this turn. With an OK stop and no
	 *  model output the caller would otherwise receive an empty final report
	 *  (the reporter's stopReason "stop" after a failed run_command). */
	sawToolError: boolean;
	lastToolError: { name: string; message: string } | null;
	/** Resolved once per turn so streaming deltas do not re-read config.json. */
	usageMode: UsageEstimate;
}

/** Map our config knobs onto ACP session modes. skipPermissions=false also
 *  fail-closes the in-connection permission handler (reject options), so the
 *  modes keep their server-side meaning. Provider plan turns are refused
 *  because agy does not enforce review-only writes. */
export function acpMode(mode: string, skipPermissions: boolean): string {
	if (skipPermissions) return "accept-edits";
	return mode === "plan" ? "plan" : mode === "accept-edits" ? "accept-edits" : "default";
}

export class AcpDriver implements TurnDriver {
	#opts: AcpDriverOptions;
	#state: DriverState = "idle";
	#conn: AcpConnection | undefined;
	#connectPromise: Promise<AcpConnection> | undefined;
	/** Single-slot pre-warmed session (booted in background on model_select so
	 *  Turn 1 skips the 2.5-3.5s backend boot + auth + session/new round-trip). */
	#warmSession: { conn: AcpConnection; cwd: string; promise: Promise<{ sessionId: string }> } | undefined;
	#generation = 0;
	#active: ActiveTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	#lifecycle: string[] = [];
	#onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	/** Per-connection, per-session applied config so unchanged reused turns
	 *  skip redundant session/set_config_option RPCs. */
	#sessionConfigs = new WeakMap<AcpConnection, Map<string, { state: SessionConfigState; mode?: string }>>();
	#stats = {
		spawns: 0,
		turns: 0,
		sessionsCreated: 0,
		sessionsLoaded: 0,
		kills: 0,
	};
	#serverVersion: string | undefined;
	#lastSessionId: string | undefined;
	#agentInfo: { name?: string; title?: string } | undefined;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		this.#log("driver-created", { bin: typeof opts.bin === "function" ? "(resolved per turn)" : opts.bin });
	}

	get state(): DriverState {
		return this.#state;
	}

	get turnAborted(): boolean {
		return this.#active?.aborted === true;
	}

	get activeHandle(): TurnHandle | null {
		const t = this.#active;
		return t && !t.closed ? this.#makeHandle(t) : null;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#onTurnEnd = fn;
	}

	/** Inject a synthetic activity into the live turn (bridge inbox). Parks the
	 *  turn: suspends the idle timer and pauses the overall deadline. */
	pushExternal(activity: DriverActivity): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (activity.type === "bridge_call") {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		this.#emit(t, activity);
	}

	/** Run the human permission dialog with the turn parked: same budget
	 *  semantics as bridge parks (dialog time does not consume the deadline).
	 *  The finally unparks the CAPTURED turn, never whatever is active at
	 *  exit: the turn can close mid-dialog (abort, server death) and a new
	 *  turn must not inherit this park's accounting. */
	async #parkForPermission(req: AcpPermissionRequest, signal: AbortSignal): Promise<string | null | undefined> {
		const t = this.#active;
		const parked = t !== undefined && !t.closed;
		if (parked) {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		try {
			return await this.#opts.onPermissionRequest!(req, signal);
		} finally {
			if (parked && !t.closed && t.parks > 0) {
				t.parks -= 1;
				if (t.parks === 0) {
					this.#armIdle(t);
					this.#resumeOverall(t);
					this.#log("unparked");
				}
			}
		}
	}

	kickIdle(): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (t.parks > 0) t.parks -= 1;
		if (t.parks === 0) {
			this.#armIdle(t);
			this.#resumeOverall(t);
			this.#log("unparked");
		}
	}

	/** Pre-warm the `agy acp` process, backend boot, and an initial session for
	 *  `cwd` while the user types their first prompt. Best-effort and never
	 *  throws: any failure is cleared so Turn 1 surfaces real errors normally. */
	warm(cwd: string): Promise<void> {
		if (this.#active) return Promise.resolve();
		if (
			this.#warmSession &&
			this.#warmSession.cwd === cwd &&
			this.#warmSession.conn === this.#conn &&
			this.#conn?.alive
		) {
			return this.#warmSession.promise.then(
				() => {},
				() => {},
			);
		}
		return this.#ensureConnection(cwd)
			.then((conn) => {
				if (this.#conn !== conn || !conn.alive || this.#active) return;
				if (this.#warmSession && this.#warmSession.conn === conn && this.#warmSession.cwd === cwd) {
					return this.#warmSession.promise.then(
						() => {},
						() => {},
					);
				}
				this.#log("session-warm-start", { cwd });
				const promise = conn.newSession(cwd);
				this.#warmSession = { conn, cwd, promise };
				return promise.then(
					(created) => {
						this.#log("session-warm-ready", { sessionId: created.sessionId });
					},
					(err) => {
						if (this.#warmSession?.promise === promise) this.#warmSession = undefined;
						this.#log("session-warm-failed", { message: describe(err) });
					},
				);
			})
			.catch((err) => {
				this.#log("warm-connect-failed", { message: describe(err) });
			});
	}

	/** Turns are serialized; a parked turn stays open and the continuation
	 *  path uses reentry() (same contract as the stream-json driver). */
	run(request: DriverTurnRequest): Promise<TurnHandle> {
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((r) => (release = r));
		return prev
			.then(() => this.#runExclusive(request))
			.then((handle) => {
				void handle.outcome.catch(() => {}).then(() => release());
				return handle;
			})
			.catch((err) => {
				release();
				throw err;
			});
	}

	reentry(): TurnHandle | null {
		return this.activeHandle;
	}

	#runExclusive(request: DriverTurnRequest): Promise<TurnHandle> {
		// No shutdown latch here: pi fires session_shutdown on /new, /resume and
		// /fork (not only process exit), so a closed driver must respawn on the
		// next turn instead of rejecting forever. Regression 2026-09-07:
		// /compact after a model switch failed with "ACP driver is shut down."
		if (request.signal?.aborted) return Promise.reject(new Error("aborted before start"));

		const turn = this.#createTurn(request);
		this.#active = turn;
		this.#state = "running";
		this.#stats.turns += 1;
		this.#log("turn-start", {
			model: request.model,
			effort: request.effort,
			mode: request.mode,
			conversation: request.conversationId ?? null,
			images: request.images?.length ?? 0,
			contextBlock: request.contextBlock ? true : undefined,
		});

		// Abort wiring first: a kill during session setup must still settle the
		// turn (Gate D teardown applies from the first request).
		if (request.signal) {
			const signal = request.signal;
			const onAbort = () => void this.#abortTurn(turn);
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
				turn.detachAbort = () => signal.removeEventListener("abort", onAbort);
			}
		}

		// Execute asynchronously: the handle returns as soon as the prompt is
		// dispatched, and activities stream through next() (stream-json contract).
		void this.#executeTurn(turn).catch((err: unknown) => {
			this.#failTurn(turn, `ACP turn failed: ${describe(err)}`);
		});
		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveTurn): Promise<void> {
		// Reassigned when a load failure applies the request's fresh-mode
		// fallback (issue #25): everything after session setup must read the
		// swapped variant.
		let request = turn.request;
		const conn = await this.#ensureConnection(request.cwd);
		let reused = false;

		// Session: load (resume) or create. Load failures fall back to a fresh
		// session — a missing conversation must not fail the turn (9.4).
		try {
			if (request.conversationId) {
				// Discard any pre-warmed fresh session; the backend is still warm.
				const staleWarm = this.#warmSession;
				this.#warmSession = undefined;
				if (staleWarm && staleWarm.conn === conn) {
					void staleWarm.promise
						.then((s) => {
							if (conn.alive && s.sessionId !== request.conversationId) {
								return conn.closeSession(s.sessionId);
							}
						})
						.catch(() => {});
				}
				if (conn.reuseSession(request.conversationId)) {
					reused = true;
					this.#log("session-reuse", { sessionId: request.conversationId });
				} else {
					this.#log("session-load", { sessionId: request.conversationId });
					this.#stats.sessionsLoaded += 1;
					await conn.loadSession(request.conversationId, request.cwd);
					this.#seedSessionConfig(conn, request.conversationId);
				}
				turn.sessionId = request.conversationId;
			} else {
				let created: { sessionId: string } | undefined;
				const warm = this.#warmSession;
				this.#warmSession = undefined;
				if (warm && warm.conn === conn && warm.cwd === request.cwd) {
					try {
						created = await warm.promise;
						this.#log("session-warm-hit", { sessionId: created.sessionId });
					} catch {
						if (turn.aborted || !conn.alive) throw new Error("warm session failed");
					}
				} else if (warm && warm.conn === conn) {
					void warm.promise
						.then((s) => (conn.alive ? conn.closeSession(s.sessionId) : undefined))
						.catch(() => {});
				}
				if (!created) {
					created = await this.#newSessionWithOptionalRetry(conn, turn);
				}
				turn.sessionId = created.sessionId;
				this.#seedSessionConfig(conn, created.sessionId);
				this.#stats.sessionsCreated += 1;
				this.#log("session-new", { sessionId: created.sessionId });
			}
		} catch (err) {
			if (turn.aborted) {
				this.#settle(turn, {
					conversationId: turn.sessionId,
					status: "OK",
					response: turn.response.text,
					finished: true,
					aborted: true,
				});
				return;
			}
			if (isAgyAuthError(err)) {
				this.#failTurn(turn, describe(err));
				return;
			}
			if (request.conversationId) {
				this.#log("session-load-failed-creating-fresh", {
					sessionId: request.conversationId,
					message: err instanceof Error ? err.message : String(err),
				});
				// Sync hook BEFORE the fresh creation: the provider invalidates
				// and re-prepares without an orphaned session (a hook failure
				// after newSession would strand the created conversation).
				let rebuild: { prompt: string; contextBlock?: { uri: string; text: string }; images?: Array<{ data: string; mimeType: string }> } | undefined;
				try {
					rebuild = request.onSessionLoadFailed?.({ sessionId: request.conversationId, error: err }) || undefined;
				} catch (hookErr) {
					this.#failTurn(turn, `ACP session-load hook failed: ${describe(hookErr)}`);
					return;
				}
				try {
					const created = await conn.newSession(request.cwd);
					turn.sessionId = created.sessionId;
					this.#seedSessionConfig(conn, created.sessionId);
					this.#stats.sessionsCreated += 1;
				} catch (err2) {
					this.#failTurn(turn, `ACP session failed: ${describe(err2)}`);
					return;
				}
				if (rebuild) {
					// The recreated conversation holds nothing: swap in the sync
					// rebuild input — a fresh conversation needs the full history
					// block and the complete image set.
					this.#log("session-load-fallback-applied", { sessionId: request.conversationId, source: "sync-rebuild" });
					request = {
						...request,
						prompt: rebuild.prompt,
						contextBlock: rebuild.contextBlock,
						...(rebuild.images ? { images: rebuild.images } : {}),
					};
					turn.request = request;
				} else if (request.fallback) {
					// Digest mode: swap in the as-if-fresh variant the provider
					// prebuilt (system prompt + full bound:false digest) instead
					// of shipping the bound-mode prompt blind.
					this.#log("session-load-fallback-applied", { sessionId: request.conversationId, source: "digest-fallback" });
					request = { ...request, prompt: request.fallback.prompt, contextBlock: request.fallback.contextBlock };
					turn.request = request;
				}
			} else {
				this.#failTurn(turn, `ACP session failed: ${describe(err)}`);
				return;
			}
		}
		if (turn.closed) return;

		// Binding hook before config apply: the provider persists the binding
		// before model config/prompt, so a later failure cannot leave state
		// that claims a session the transport never confirmed. fresh compares
		// ids, not request.conversationId: a load-failure fresh session must
		// report fresh despite the stale request id.
		try {
			await request.onSessionBound?.({ sessionId: turn.sessionId, reused, fresh: turn.sessionId !== request.conversationId });
		} catch (err) {
			this.#failTurn(turn, `ACP session-bound hook failed: ${describe(err)}`);
			return;
		}

		// Config: model + mode. Model failure fails the turn (wrong-model turns
		// are a parity break); mode failure is best-effort (auto policy makes
		// the modes converge anyway).
		try {
			await this.#sessionStep(conn, turn, reused, () => this.#applyTurnConfig(conn, turn));
		} catch (err) {
			this.#failTurn(turn, `ACP model selection failed: ${describe(err)}`);
			return;
		}
		if (turn.closed) return;

		// Timers: overall (turn deadline, pause-aware) + idle (inactivity).
		this.#armOverall(turn);
		this.#armIdle(turn);
		// Estimates cover servers without exact PromptResponse.usage. Native
		// agy replaces them with exact counts when the prompt completes.
		this.#emitLiveEstimate(turn);

		// Prompt. Updates stream through the connection's onUpdate callback.
		try {
			// Nothing to cancel before the prompt RPC exists; see promptStarted.
			// attempted stamps only after the write-ahead hook passed: a hook
			// failure means the prompt never went out (unconfirmed, not unknown).
			try {
				await request.onBeforePrompt?.({ sessionId: turn.sessionId });
			} catch (err) {
				this.#failTurn(turn, `ACP before-prompt hook failed: ${describe(err)}`);
				return;
			}
			turn.promptStarted = true;
			const result = await this.#sessionStep(
				conn,
				turn,
				reused,
				() => conn.prompt(turn.sessionId, request.prompt, request.images, request.contextBlock),
				// A load does not preserve config; re-apply before re-prompting.
				() => this.#applyTurnConfig(conn, turn),
			);
			if (turn.closed) return;
			turn.sawResult = true;
			// Exact PromptResponse.usage supersedes every partial estimate, but
			// its total is a billing sum over all inferences, not context (see
			// #derivedContextTokens): correct it before it reaches pi's gauge.
			let settleUsage: AgyUsage | undefined;
			if (result.usage) {
				settleUsage = this.#contextCorrectedUsage(turn, result.usage);
				this.#emit(turn, { type: "usage", usage: settleUsage });
			}
			const mapped = mapStopReason(result.stopReason);
			if (!KNOWN_STOP_REASONS.has(String(result.stopReason))) {
				// "stop" (issue #18 F4) is not an ACP enum value; silence would
				// hide exactly the server drift that produced the empty report.
				this.#log("acp-unknown-stop-reason", { stopReason: result.stopReason });
			}
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: mapped.status,
				response: turn.response.text,
				usage: settleUsage,
				error: mapped.error,
				finished: true,
				aborted: mapped.aborted,
			});
		} catch (err) {
			if (turn.closed) return;
			const aborted = turn.aborted;
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: aborted ? "OK" : "ERROR",
				response: turn.response.text,
				error: aborted ? undefined : `ACP prompt failed: ${describe(err)}`,
				finished: true,
				aborted,
			});
		}
	}

	#sessionConfigMap(conn: AcpConnection): Map<string, { state: SessionConfigState; mode?: string }> {
		let map = this.#sessionConfigs.get(conn);
		if (!map) {
			map = new Map();
			this.#sessionConfigs.set(conn, map);
		}
		return map;
	}

	#seedSessionConfig(conn: AcpConnection, sessionId: string): void {
		const state = parseSessionConfigState(conn.lastConfigOptions);
		const list = Array.isArray(conn.lastConfigOptions) ? (conn.lastConfigOptions as AcpConfigOption[]) : [];
		const modeOpt = list.find((c) => c?.category === "mode" || c?.id === "mode");
		const mode = typeof modeOpt?.currentValue === "string" ? modeOpt.currentValue : undefined;
		this.#sessionConfigMap(conn).set(sessionId, { state, ...(mode ? { mode } : {}) });
	}

	/** Model + thought level (parity-critical), then mode (best-effort: auto
	 *  policy converges the modes anyway). Skips RPCs whose value is already
	 *  applied on this held session. */
	#applyTurnConfig(conn: AcpConnection, turn: ActiveTurn): Promise<void> {
		const request = turn.request;
		return (async () => {
			const map = this.#sessionConfigMap(conn);
			const tracked = map.get(turn.sessionId) ?? { state: { thoughtOptions: [] } };
			const targetEffort: AgyEffort | undefined =
				request.effort && isAgyEffort(request.effort) ? request.effort : undefined;
			const switches = planConfigOptionSwitches(
				tracked.state,
				request.model,
				targetEffort,
				targetEffort ? [targetEffort] : undefined,
			);
			for (const sw of switches) {
				await conn.setConfigOption(turn.sessionId, sw.configId, sw.value);
				const echoed = parseSessionConfigState(conn.lastConfigOptions);
				if (sw.configId === "model") {
					tracked.state.currentModel = sw.value;
					tracked.state.thoughtOptions = echoed.thoughtOptions;
					tracked.state.currentThoughtLevel = echoed.currentThoughtLevel;
				} else if (sw.configId === "thought_level") {
					tracked.state.currentThoughtLevel = sw.value as AgyEffort;
					if (echoed.thoughtOptions.length > 0) tracked.state.thoughtOptions = echoed.thoughtOptions;
				}
			}
			const targetMode = acpMode(request.mode, request.skipPermissions);
			if (tracked.mode !== targetMode) {
				try {
					await conn.setConfigOption(turn.sessionId, "mode", targetMode);
					tracked.mode = targetMode;
				} catch (err) {
					this.#log("mode-apply-failed", { message: describe(err) });
				}
			}
			map.set(turn.sessionId, tracked);
		})();
	}

	/** Reload-retry for reused sessions: agy may drop a held session, and the
	 *  reload is the only restore. Only quiet, live turns retry — a turn that
	 *  already streamed output or parks would double-run side effects, and a
	 *  closing turn (abort, timer, connection exit) must settle as-is. */
	async #sessionStep<T>(
		conn: AcpConnection,
		turn: ActiveTurn,
		reused: boolean,
		step: () => Promise<T>,
		onReload?: () => Promise<void>,
	): Promise<T> {
		const retryable = () =>
			reused &&
			!turn.closed &&
			!turn.aborted &&
			turn.abortedBy === null &&
			turn.textDeltas === 0 &&
			turn.thoughtDeltas === 0 &&
			turn.toolCalls.size === 0 &&
			turn.parks === 0;
		try {
			return await step();
		} catch (err) {
			if (!retryable() || isAgyAuthError(err)) throw err;
			this.#log("session-reload-retry", { sessionId: turn.sessionId, message: describe(err) });
			conn.dropSession(turn.sessionId);
			this.#sessionConfigMap(conn).delete(turn.sessionId);
			this.#stats.sessionsLoaded += 1;
			await conn.loadSession(turn.sessionId, turn.request.cwd);
			this.#seedSessionConfig(conn, turn.sessionId);
			if (!retryable()) throw err;
			this.#armIdle(turn);
			if (onReload) await onReload();
			return await step();
		}
	}

	#makeHandle(turn: ActiveTurn): TurnHandle {
		return {
			id: turn.id,
			outcome: turn.outcome,
			next: () => this.#nextActivity(turn),
			pushExternal: (activity) => this.pushExternal(activity),
		};
	}

	async #nextActivity(turn: ActiveTurn): Promise<DriverActivity | null> {
		for (;;) {
			if (turn.buffer.length > 0) return turn.buffer.shift() ?? null;
			if (turn.closed) return null;
			await new Promise<void>((r) => turn.wake.push(r));
		}
	}

	#emit(turn: ActiveTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		if (turn.wake.length > 0) turn.wake.shift()!();
		turn.buffer.push(activity);
	}

	#onConnectionUpdate(sessionId: string | null, update: unknown): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (sessionId !== null && sessionId !== turn.sessionId) return;
		if (turn.idleTimer) turn.idleTimer.refresh();
		const mapped = mapUpdate(update);
		if (!mapped) return;
		switch (mapped.kind) {
			case "text": {
				const emit = turn.response.append(mapped.delta);
				if (emit) {
					turn.textDeltas += 1;
					turn.textTokens += estimateTokens(emit);
					turn.toolBatchOpen = false;
					this.#emitLiveEstimate(turn);
					this.#emit(turn, { type: "text", delta: emit });
				}
				return;
			}
			case "thought": {
				if (!mapped.delta) return;
				turn.thoughtDeltas += 1;
				turn.thoughtTokens += estimateTokens(mapped.delta);
				turn.toolBatchOpen = false;
				this.#emitLiveEstimate(turn);
				this.#emit(turn, { type: "thought", delta: mapped.delta });
				return;
			}
			case "usage": {
				// Occupancy frames are real server data, not the Gate B synthetic:
				// surface them live so pi's gauge tracks the turn (toPiUsage only
				// overwrites the fields the activity carries).
				turn.contextUsed = mapped.used;
				this.#emit(turn, { type: "usage", usage: { total_tokens: mapped.used } });
				return;
			}
			case "tool_start": {
				// One inference can issue several calls in parallel (and complete
				// them out of order); the divisor must count inference batches, not
				// frames. A batch opens on the first tool_call after model output
				// and only model output closes it, so interleaved completions and
				// duplicate tool_call frames never split or re-open one.
				if (!turn.toolBatchOpen) {
					turn.toolBatches += 1;
					turn.toolBatchOpen = true;
				}
				const entry = { name: mapped.name, args: mapped.args, diff: mapped.diff, mcpServer: mapped.mcpServer };
				turn.toolCalls.set(mapped.toolCallId, entry);
				// A native tool can run silently for longer than the inactivity
				// budget (builds, installs): re-arm with the long open-tool ceiling.
				this.#armIdle(turn);
				this.#emit(turn, { type: "tool_start", name: mapped.name, args: mapped.args, mcpServer: mapped.mcpServer, toolCallId: mapped.toolCallId, frame: mapped.frame });
				return;
			}
			case "tool_done": {
				let entry = turn.toolCalls.get(mapped.toolCallId);
				if (!entry && turn.toolCalls.size === 1) {
					// The server can finish an approved tool under a different id.
					// Adopt only when exactly one call is pending: with concurrent
					// tools, guessing would attach an edit diff to the wrong file.
					// Residual: an unrelated done with an unknown id still pairs
					// with the pending entry; strictly better than guessing ANY id.
					entry = turn.toolCalls.values().next().value;
					turn.toolCalls.clear();
				}
				turn.toolCalls.delete(mapped.toolCallId);
				if (turn.toolCalls.size === 0) this.#armIdle(turn);
				const name = entry?.name ?? "tool";
				const args = entry?.args ?? {};
				// Native diff from the stored tool_call frame; the update's own
				// diff (future builds) wins when present.
				this.#emit(turn, { type: "tool_done", name, args, output: mapped.output, diff: mapped.diff ?? entry?.diff, mcpServer: mapped.mcpServer ?? entry?.mcpServer, toolCallId: mapped.toolCallId, frame: mapped.frame });
				return;
			}
			case "tool_error": {
				const entry = turn.toolCalls.get(mapped.toolCallId);
				turn.toolCalls.delete(mapped.toolCallId);
				if (turn.toolCalls.size === 0) this.#armIdle(turn);
				const name = entry?.name ?? "tool";
				// Only native failures feed the silent-failure note: bridge tool
				// errors are pi's own parking surface (the provider already surfaces
				// them), not an agy-native tool the model failed to recover from.
				const failedServer = mapped.mcpServer ?? entry?.mcpServer;
				if (!failedServer) {
					turn.sawToolError = true;
					turn.lastToolError = { name, message: mapped.message };
				}
				this.#emit(turn, { type: "tool_error", name, message: mapped.message, mcpServer: failedServer, toolCallId: mapped.toolCallId, frame: mapped.frame });
				return;
			}
			case "replay_user":
				return; // load replay: history, never live text
		}
	}

	#onConnectionExit(conn: AcpConnection, info: { code: number | null; signal: string | null; stderrTail: string }): void {
		if (this.#conn !== conn) {
			// A replaced connection can report its death after the replacement
			// spawns: its turn is long gone and the new connection owns the
			// driver state. Clobbering #conn here would orphan the live one.
			this.#log("stale-connection-exited", { tail: info.stderrTail.slice(-200) });
			return;
		}
		const turn = this.#active;
		this.#conn = undefined;
		this.#connectPromise = undefined;
		if (this.#warmSession?.conn === conn) this.#warmSession = undefined;
		this.#state = "dead";
		// Teardown exits (abort kill, shutdown, idle recycle) are deliberate:
		// their stderr tail must never reach the UI. Only a live turn dying
		// mid-flight is user-reportable, and it surfaces as a normal turn
		// error, not as raw console noise.
		const turnActive = Boolean(turn && !turn.closed && !turn.aborted && !turn.sawResult);
		this.#log("connection-exited", {
			expected: !turnActive,
			code: info.code,
			signal: info.signal,
			tail: info.stderrTail.slice(-200),
		});
		if (!turn || turn.closed) return;
		if (turn.aborted || turn.sawResult) {
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: turn.response.text.length > 0 || turn.sawResult ? "OK" : "UNKNOWN",
				response: turn.response.text,
				finished: true,
				aborted: turn.aborted,
			});
			return;
		}
		// A silent death (no stderr) leaves only the exit code/signal as a
		// clue; surface it so the failure is not a bare "exited unexpectedly".
		const where = info.signal ? ` (signal ${info.signal})` : info.code !== null ? ` (code ${info.code})` : "";
		this.#failTurn(turn, `Antigravity session exited unexpectedly${where}; it restarts on the next turn`);
	}

	#ensureConnection(cwd: string): Promise<AcpConnection> {
		if (this.#conn?.alive && !this.#connectPromise) return Promise.resolve(this.#conn);
		if (this.#connectPromise) return this.#connectPromise;
		this.#generation += 1;
		this.#state = "starting";
		this.#stats.spawns += 1;
		const conn = new AcpConnection({
			bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin,
			binArgs: typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs,
			isolateHome: this.#opts.isolateHome,
			extraBlockedNativeTools: this.#opts.extraBlockedNativeTools,
			extraEnv: this.#opts.extraEnv,
			cwd,
			mcpServers: this.#opts.mcpServers,
			log: (msg, data) => this.#log(msg, data),
			// Fail-closed permissions: skipPermissions answers allow unless the
			// approval gate is active; then (and for non-skip turns) a standing
			// policy decides (approvals.mode allow widens to auto), everything
			// else goes to the human handler or denies.
			permissions: () =>
				this.#active?.request.skipPermissions && !this.#opts.gateActive?.()
					? "auto"
					: (this.#opts.permissionPolicy?.() ?? "deny"),
			onPermissionRequest: this.#opts.onPermissionRequest
				? (req, signal) => this.#parkForPermission(req, signal)
				: undefined,
			canPrompt: this.#opts.interactive,
			permissionParkMs: this.#opts.permissionParkMs,
			sessionOpTimeoutMs: this.#opts.sessionOpTimeoutMs,
			onUpdate: (sessionId, update) => this.#onConnectionUpdate(sessionId, update),
			onExit: (info) => this.#onConnectionExit(conn, info),
		});
		this.#conn = conn;
		this.#log("spawn", { bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin });
		const connecting = conn
			.start()
			.then(() => {
				if (this.#connectPromise === connecting) this.#connectPromise = undefined;
				if (this.#conn !== conn || !conn.alive) {
					conn.kill();
					throw new Error("ACP connection closed during startup");
				}
				this.#serverVersion = conn.serverVersion();
				const info = conn.agentInfo as { name?: unknown; title?: unknown } | undefined;
				this.#agentInfo = {
					name: typeof info?.name === "string" ? info.name : undefined,
					title: typeof info?.title === "string" ? info.title : undefined,
				};
				this.#state = "ready";
				return conn;
			})
			.catch((err) => {
				// A server that spawned but failed the handshake (init timeout,
				// auth hang) must not leak: it is detached, so it outlives pi.
				if (this.#connectPromise === connecting) this.#connectPromise = undefined;
				if (this.#conn === conn) {
					this.#state = "dead";
					this.#conn = undefined;
				}
				conn.kill();
				this.#log("start-failed", { message: describe(err) });
				throw err;
			});
		this.#connectPromise = connecting;
		return connecting;
	}

	/** Send native cancellation, then wait for the prompt or tear down. */
	async #abortTurn(turn: ActiveTurn): Promise<void> {
		if (turn.closed) return;
		turn.aborted = true;
		turn.abortedBy = "signal";
		// A second abort path (provider and signal both firing) must not send a
		// second session/cancel or restart the safety-net poll.
		if (turn.cancelSent) return;
		const conn = this.#conn;
		// No session yet (killed during setup), no live connection, or a server
		// already known not to implement cancel: teardown directly.
		if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
			this.#teardownAbort(turn);
			return;
		}
		try {
			turn.cancelSent = true;
			conn.cancel(turn.sessionId);
			// Cancel accepted: the prompt result (stopReason cancelled) settles
			// the turn through the normal path. Safety net below in case the
			// server never answers.
			const started = this.#nowMs();
			const check = setInterval(() => {
				if (turn.closed) {
					clearInterval(check);
					return;
				}
				if (this.#nowMs() - started > 10_000) {
					clearInterval(check);
					this.#teardownAbort(turn);
				}
			}, 250);
			// unref: this safety net must not hold a quitting pi open.
			check.unref?.();
		} catch (err) {
			this.#log("cancel-failed", { message: describe(err) });
			this.#teardownAbort(turn);
		}
	}

	/** Gate D teardown: reject everything pending, kill the process. The turn
	 *  settles through the connection-exit path as aborted. */
	#teardownAbort(turn: ActiveTurn): void {
		this.#stats.kills += 1;
		this.#log("teardown-abort", { sessionId: turn.sessionId });
		turn.aborted = true;
		this.#conn?.abortAll("abort: connection torn down");
		this.#conn?.kill();
	}

	#createTurn(request: DriverTurnRequest): ActiveTurn {
		let resolve!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => (resolve = r));
		const turn: ActiveTurn = {
			id: randomUUID().slice(0, 8),
			request,
			sessionId: "",
			buffer: [],
			wake: [],
			closed: false,
			resolve,
			outcome,
			response: new TextAccumulator(),
			textTokens: 0,
			thoughtTokens: 0,
			textDeltas: 0,
			thoughtDeltas: 0,
			estimatedInputTokens: estimateTokens(request.contextBlock?.text ? `${request.prompt}\n${request.contextBlock.text}` : request.prompt),
			toolBatches: 0,
			toolBatchOpen: false,
			contextUsed: undefined,
			sawResult: false,
			promptStarted: false,
			aborted: false,
			cancelSent: false,
			abortedBy: null,
			parks: 0,
			overallDeadline: null,
			overallRemainingMs: null,
			toolCalls: new Map(),
			sawToolError: false,
			lastToolError: null,
			usageMode: this.#usageMode(),
		};
		return turn;
	}

	// --- timers ----------------------------------------------------------------

	#overallBudgetMs(turn: ActiveTurn): number {
		return (turn.request.timeoutMin ?? 10) * 60_000;
	}

	#idleBudgetMs(turn: ActiveTurn): number {
		return (turn.request.inactivityMin ?? 5) * 60_000;
	}

	#nowMs(): number {
		return Date.now();
	}

	#armOverall(turn: ActiveTurn): void {
		const budget = this.#overallBudgetMs(turn);
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		// Parked before timers armed (setup-time park): the turn is PAUSED from
		// birth. Keep the pause invariant (deadline === null) and store the full
		// budget; kickIdle() resumes the timer on unpark. A stale non-null
		// deadline here would make the next #pauseOverall recompute the
		// remaining budget against a wall-clock instant that never ran.
		if (turn.parks > 0) {
			turn.overallDeadline = null;
			turn.overallRemainingMs = budget;
			return;
		}
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, budget);
	}

	#startOverallTimer(turn: ActiveTurn, ms: number): void {
		// 0 disables the deadline (config turnTimeoutMin: 0). setTimeout(fn, 0)
		// would fire instantly and kill every turn, guard or not.
		if (ms <= 0) return;
		// The deadline lives HERE, not just in the callers: the running branch
		// of #armOverall never assigns it, and #pauseOverall keys off
		// `deadline !== null` to do anything at all. Without this line every
		// post-arm park is a silent no-op and the timer ticks through the park.
		turn.overallDeadline = this.#nowMs() + ms;
		turn.overallTimer = setTimeout(() => {
			if (turn.closed) return;
			turn.abortedBy = "timer";
			this.#log("timeout", { sessionId: turn.sessionId });
			this.#conn?.abortAll("turn deadline");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP turn exceeded the ${(this.#overallBudgetMs(turn) / 60_000) | 0}m deadline`);
		}, ms);
	}

	/** Pause WITHOUT resetting the deadline (remaining-budget semantics: the
	 *  overall timer is a turn deadline, not an inactivity guard). */
	#pauseOverall(turn: ActiveTurn): void {
		if (turn.overallDeadline === null) return;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		turn.overallTimer = undefined;
		turn.overallRemainingMs = Math.max(0, turn.overallDeadline - this.#nowMs());
		// Null the deadline: a nested park (parks > 1) must not recompute the
		// remaining budget against a stale wall-clock instant — parked time does
		// not consume budget.
		turn.overallDeadline = null;
	}

	#resumeOverall(turn: ActiveTurn): void {
		if (turn.overallRemainingMs === null) return;
		const remaining = turn.overallRemainingMs;
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, remaining);
	}

	#armIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		if (turn.parks > 0) return; // parked: idle timer resumes on unpark
		let idleMs = this.#idleBudgetMs(turn);
		// 0 disables the stall guard (config inactivityTimeoutMin: 0).
		if (idleMs <= 0) return;
		// A native tool is open: silence is expected, so allow a long ceiling
		// instead of the normal budget. Re-armed with the normal one when the last
		// tool ends.
		if (turn.toolCalls.size > 0) idleMs = Math.max(idleMs, this.#opts.openToolIdleCeilingMs ?? 30 * 60_000);
		turn.idleTimer = setTimeout(() => {
			if (turn.closed) return;
			this.#log("stall", { sessionId: turn.sessionId });
			this.#conn?.abortAll("idle stall");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP stalled for ${(idleMs / 60_000) | 0}m with no output`);
		}, idleMs);
	}

	#clearIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
	}

	// --- settling ----------------------------------------------------------------

	#settle(turn: ActiveTurn, outcome: TurnOutcome): void {
		if (turn.closed) return;
		// Provenance for the sync settle contract, populated once here so the
		// failTurn, connection-exit and abort paths all carry it (??= keeps any
		// explicitly set value).
		outcome.promptAttempted ??= turn.promptStarted;
		outcome.promptTerminal ??= turn.sawResult;
		const flushed = turn.response.flush();
		if (flushed) {
			turn.textDeltas += 1;
			turn.textTokens += estimateTokens(flushed);
			this.#emit(turn, { type: "text", delta: flushed });
		}
		outcome.response = turn.response.text;
		// Issue #18 F4: a native tool failed, the model never spoke, and the
		// server still ended OK (its "stop" is not even an ACP enum value).
		// An empty final report hides the failure from the pi caller.
		if (outcome.status === "OK" && !outcome.aborted && !outcome.response.trim() && turn.sawToolError && turn.lastToolError) {
			// rawOutput rides unfiltered in the message; redact, collapse to one
			// line and cap - this text lands in the transcript and later in the
			// model's context digest.
			const detail = redactText(turn.lastToolError.message).replace(/\s+/g, " ").trim().slice(0, 300);
			outcome.response = `[bridge] The turn ended without model output. A native tool failed earlier in this turn: ${turn.lastToolError.name}${detail ? ` (${detail})` : ""}.`;
		}
		// Gate B stopgap: synthesize usage on clean turns while the server sends
		// none. Runs BEFORE close so the usage activity drains through the
		// normal #nextActivity loop (provider maps it onto partial.usage).
		if (outcome.status === "OK" && !outcome.aborted && outcome.usage === undefined) {
			const usage = this.#syntheticUsage(turn);
			if (usage) {
				outcome.usage = usage;
				this.#emit(turn, { type: "usage", usage });
			}
		}
		turn.closed = true;
		turn.detachAbort?.();
		turn.detachAbort = undefined;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		this.#active = undefined;
		this.#state = this.#conn?.alive ? "ready" : "dead";
		if (outcome.conversationId) this.#lastSessionId = outcome.conversationId;
		for (const wake of turn.wake) wake();
		turn.wake = [];
		if (outcome.aborted && turn.abortedBy === null) turn.abortedBy = "signal";
		turn.resolve(outcome);
		try {
			this.#onTurnEnd?.(outcome);
		} catch {
			/* listener errors must not break settling */
		}
	}

	#failTurn(turn: ActiveTurn, message: string): void {
		this.#settle(turn, {
			conversationId: turn.sessionId,
			status: "ERROR",
			response: turn.response.text,
			error: message,
			finished: true,
			aborted: turn.aborted,
		});
	}

	#sessionRetryOnTimeout(): boolean {
		const opt = this.#opts.sessionRetryOnTimeout;
		return (typeof opt === "function" ? opt() : opt) === true;
	}

	async #newSessionWithOptionalRetry(conn: AcpConnection, turn: ActiveTurn): Promise<{ sessionId: string }> {
		try {
			return await conn.newSession(turn.request.cwd);
		} catch (err) {
			if (
				err instanceof JsonRpcTimeoutError &&
				!turn.aborted &&
				conn.alive &&
				this.#sessionRetryOnTimeout()
			) {
				this.#log("session-new-retry", { timeoutMs: err.timeoutMs });
				return await conn.newSession(turn.request.cwd);
			}
			throw err;
		}
	}

	/** Usage synthesis mode, resolved per turn (follows live config). */
	#usageMode(): UsageEstimate {
		const opt = this.#opts.usageEstimate;
		return (typeof opt === "function" ? opt() : opt) ?? "estimate";
	}

	/** Update Pi's partial usage before the next visible text/thought delta.
	 *  This is not provider-reported billing or an exact context-window count. */
	#emitLiveEstimate(turn: ActiveTurn): void {
		const usage = this.#syntheticUsage(turn);
		if (usage) this.#emit(turn, { type: "usage", usage });
	}

	#syntheticUsage(turn: ActiveTurn): AgyUsage | undefined {
		// Superseded only by EXACT PromptResponse.usage. Short-circuit before
		// inspecting synthesis state so post-turn-1 deltas do zero work.
		if (this.#conn?.exactUsageSeen) return undefined;
		const mode = turn.usageMode;
		if (mode === "off") return undefined;
		const usage = synthesizeUsage({
			mode,
			prompt: turn.request.prompt,
			contextText: turn.request.contextBlock?.text,
			inputTokens: turn.estimatedInputTokens,
			textTokens: turn.textTokens,
			thoughtTokens: turn.thoughtTokens,
			textDeltas: turn.textDeltas,
			thoughtDeltas: turn.thoughtDeltas,
		});
		// Observed occupancy outranks the synthetic gauge guess; the estimate's
		// in/out still feed the status line on servers without PromptResponse.usage.
		if (usage && turn.contextUsed !== undefined) return { ...usage, total_tokens: turn.contextUsed };
		return usage;
	}

	/** Keep PromptResponse.usage billing fields, replace only the context
	 *  total. Occupancy frames win; otherwise derive (issue #12, derivation
	 *  in AGENTS.md). */
	#contextCorrectedUsage(turn: ActiveTurn, usage: AgyUsage): AgyUsage {
		return { ...usage, total_tokens: turn.contextUsed ?? this.#derivedContextTokens(turn, usage) };
	}

	/** PromptResponse.usage sums input+cacheRead+output over EVERY inference
	 *  of the prompt, but pi reads Usage.totalTokens as the live context
	 *  length. Each inference's cacheRead is at least the warm prefix C0, so
	 *  the batch average lower-bounds C0 and added content reaches the total
	 *  through the Σinput term; exact at one batch (the raw aggregate). Full
	 *  derivation in AGENTS.md. */
	#derivedContextTokens(turn: ActiveTurn, usage: AgyUsage): number {
		const input = usage.input_tokens ?? 0;
		const output = usage.output_tokens ?? 0;
		const cacheRead = usage.cache_read_tokens ?? 0;
		return input + output + Math.ceil(cacheRead / (turn.toolBatches + 1));
	}

	#log(msg: string, data?: unknown): void {
		const line = `${new Date().toISOString().slice(11, 19)} ${msg}${data !== undefined ? ` ${JSON.stringify(data)}` : ""}`;
		this.#lifecycle.push(line);
		if (this.#lifecycle.length > LIFECYCLE_LIMIT) this.#lifecycle.shift();
		this.#opts.log?.(msg, data);
	}

	// --- TurnDriver surface ----------------------------------------------------

	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		this.#log(`close:${reason}${cause ? `:${cause}` : ""}`);
		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: "ERROR",
				response: turn.response.text,
				error: `ACP driver ${reason === "recycle" ? "recycled" : "shut down"} mid-turn${cause ? ` (${cause})` : ""}`,
				finished: true,
				aborted: false,
			});
		}
		this.#conn?.abortAll(`driver ${reason}`);
		this.#conn?.kill();
		this.#conn = undefined;
		this.#connectPromise = undefined;
		this.#warmSession = undefined;
		this.#state = "dead";
	}

	snapshot(): DriverSnapshot {
		return {
			state: this.#state,
			pid: this.#conn?.pid,
			conversationId: this.#active?.sessionId ?? this.#lastSessionId,
			stats: {
				spawns: this.#stats.spawns,
				turns: this.#stats.turns,
				reused: 0,
				recycles: this.#stats.kills,
				lastRecycleReason: undefined,
				recycleReasons: {},
			},
			lifecycle: [...this.#lifecycle],
			engine: "acp",
			acp: {
				sessionId: this.#active?.sessionId ?? this.#lastSessionId,
				prompts: this.#stats.turns,
				sessionsCreated: this.#stats.sessionsCreated,
				sessionsLoaded: this.#stats.sessionsLoaded,
				kills: this.#stats.kills,
				serverVersion: this.#serverVersion,
				// Connections beyond the first are server restarts (Gate D kills,
				// stale-exit replacements) = reconnects.
				reconnects: Math.max(0, this.#stats.spawns - 1),
				agentName: this.#agentInfo?.name,
				agentTitle: this.#agentInfo?.title,
				usageSeen: this.#conn?.usageSeen ?? false,
			},
		};
	}
}

function describe(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

// re-exported for the extension's doctor (server version display)
export type { AcpMcpServer } from "./connection.js";
