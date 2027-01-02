// ACP connection: owns the agy acp process, the JSON-RPC session over its
// stdio, and the protocol methods the driver needs.
//
// Verified live against agy 1.5.3:
//   - initialize: {protocolVersion:1, clientCapabilities{fs:false,terminal:false}}
//   - model and thought_level are separate session config options
//   - session/cancel is a notification; the prompt settles with stopReason cancelled
//   - session/request_permission: skipPermissions turns answer the first
//     allow option synchronously; otherwise a wired human handler PARKS the
//     request (the JSON-RPC reply waits for the decision), and everything
//     else fail-closes to the first reject option
//   - session/load replays history as notifications BEFORE its response; the
//     driver suppresses updates while the load is in flight
//   - mcpServers entries: {name, type:"http", url, headers:[]} — headers is a
//     LIST; a dead URL is accepted at session time (lazy connect)

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { frameCarriesUsage } from "./events.js";
import type { AgyUsage } from "../driver-types.js";
import { AGY_SIGN_IN_INSTRUCTION, isAgyAuthError } from "../auth.js";
import { redactText } from "../redact.js";
import { JsonRpcResponseError, JsonRpcSession, JsonRpcTimeoutError } from "./jsonrpc.js";
import { mergeGateGroupIntoAcpHome } from "../approval-hook.js";
import { registerExitCleanup } from "../mcp-server.js";
import { removeStagedAgyHome, stageAgyHome } from "./home.js";
import { registerAcpProcess } from "./process-registry.js";

export interface AcpMcpServer {
	name: string;
	type: "http" | "sse";
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface AcpSessionInfo {
	sessionId: string;
}

/** Auth failed (-32000 family). Message carries the remediation the server
 *  provided plus the /agy auth-manual pointer. */
export class AcpAuthError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AcpAuthError";
	}
}

export interface AcpConnectionOptions {
	/** Process working directory for the spawned server. */
	cwd: string;
	/** Resolved server binary (or node executable when binArgs carries the
	 *  fake-server script for tests). */
	bin: string;
	binArgs?: string[];
	/** Native agy only: filter per-pid bridges out of inherited global MCP. */
	isolateHome?: boolean | { geminiHome?: string; parentDir?: string };
	/** Additional native agy tools to block in the staged home's PreToolUse
	 *  hook (e.g. edit_file/write_file when Pi excludes edit/write). Evaluated
	 *  when staging the ACP home at connection start. */
	extraBlockedNativeTools?: readonly string[] | (() => readonly string[]);
	extraEnv?: Record<string, string>;
	log: (msg: string, data?: unknown) => void;
	/** Verified `session/update` payloads (post-suppression). */
	onUpdate: (sessionId: string | null, update: unknown) => void;	/** Process exit. Fires exactly once. */
	onExit: (info: { code: number | null; signal: string | null; stderrTail: string }) => void;
	/** mcpServers entries for session/new AND session/load (run 6: load takes
	 *  the same param). Evaluated lazily per call. */
	mcpServers?: () => AcpMcpServer[];
	/** Permission policy for session/request_permission, evaluated per request:
	 *  "auto" selects the first allow option; "deny" consults the human
	 *  handler (parking) or fail-closes to the first reject option. Absent =
	 *  deny (fail closed). */
	permissions?: () => "auto" | "deny";
	/** Human gate for "deny"-policy turns. The request is PARKED: the JSON-RPC
	 *  reply waits until the handler settles. The returned optionId is
	 *  validated against the server's options; undefined/null deny. Absent =
	 *  synchronous deny (fail closed). */
	onPermissionRequest?: AcpPermissionHandler;
	/** Park budget for one permission dialog. Tests shrink it. */
	permissionParkMs?: number;
	/** False when nobody can answer a dialog (print mode, RPC without UI).
	 *  Requests then fail closed at once: no park, no handler call, no timer.
	 *  Absent = interactive when a handler is wired. */
	canPrompt?: () => boolean;
	/** Timeout in ms for session/new, session/load, set_config_option, and
	 *  session/close. Defaults to SESSION_OP_TIMEOUT_MS (20000). */
	sessionOpTimeoutMs?: number | (() => number);
}

const INIT_TIMEOUT_MS = 30_000;
const SESSION_OP_TIMEOUT_MS = 20_000;

/** Human-decision budget for one parked permission request. Mirrors the
 *  approval-gate park budget (APPROVAL_PARK_TIMEOUT_MS): the dialog must
 *  deny by itself, never hold the agy prompt open forever. */
const PERMISSION_PARK_MS = 480_000;

/** One session/request_permission option block (the subset we consume). */
export interface AcpPermissionOption {
	optionId?: string;
	kind?: string;
	name?: string;
}

/** Payload handed to the permission handler when the server asks for a human
 *  decision. Options are server-defined data; the handler returns the chosen
 *  optionId, or undefined/null to deny. */
export interface AcpPermissionRequest {
	sessionId?: string;
	options: AcpPermissionOption[];
	toolCall?: { toolCallId?: string; kind?: string; title?: string };
}

/** `signal` aborts when the request settles without the human (cancel, park
 *  timeout, connection death): the handler must dismiss its dialog. */
export type AcpPermissionHandler = (
	req: AcpPermissionRequest,
	signal: AbortSignal,
) => Promise<string | null | undefined>;

/** Tool identity of a permission request for the log: kind, redacted title,
 *  toolCallId and field names only (no raw input, so no file contents). */
function permissionToolIdentity(params: AcpPermissionRequest | undefined): Record<string, string | string[]> {
	const tc = params?.toolCall;
	const out: Record<string, string | string[]> = {};
	if (tc && typeof tc === "object") out.fields = Object.keys(tc);
	if (typeof tc?.kind === "string") out.kind = tc.kind;
	if (typeof tc?.title === "string") out.title = redactText(tc.title).slice(0, 200);
	if (typeof tc?.toolCallId === "string") out.toolCallId = tc.toolCallId;
	return out;
}


/** Process groups of every live server this process spawned. A synchronous
 *  exit hook asks them to stop so a pi that quits (or is told to by a signal it
 *  does not handle itself) never leaves an agy tree behind. A SIGKILLed pi
 *  cannot run this; agy then exits on its own when its stdin closes, and the
 *  startup sweep (process-registry.ts) covers a server that does not. */
const liveGroups = new Map<number, () => void>();
let disposeExitHook: (() => void) | undefined;

/** How long the exit hook waits for agy to go after SIGTERM. */
const EXIT_TERM_WAIT_MS = 1500;

/** True once the process is gone or only a zombie (we are its parent and the
 *  event loop is not running, so nobody reaps it before we exit). */
export function serverGone(
	pid: number,
	run: (pid: number) => { status: number | null; stdout?: string | null; error?: Error } = (p) =>
		spawnSync("ps", ["-o", "stat=", "-p", String(p)], { encoding: "utf8", timeout: 500 }),
): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return true;
	}
	try {
		const r = run(pid);
		// A ps that did not run (missing binary, timeout) proves nothing: the
		// process answered kill(0), so it is still there. Only a ps that ran
		// and found nothing, or a zombie, counts as gone.
		if (r.error || r.status === null) return false;
		const stat = (r.stdout ?? "").trim();
		return r.status !== 0 || stat === "" || stat.startsWith("Z");
	} catch {
		return false;
	}
}

/** Exit hook: SIGTERM every live group, then tidy up the ones that went.
 *
 *  NOT SIGKILL: agy starts each native command in its own process group and
 *  stops it itself when it gets SIGTERM or sees stdin close. SIGKILL gives agy
 *  no chance to, and the command is orphaned with ppid 1 (G1: a dev server
 *  would keep its port forever). A server that is still there after the wait
 *  keeps its pid record and staged home, so the next start's sweep finds it. */
function terminateLiveGroupsSync(): void {
	const pending = new Map(liveGroups);
	liveGroups.clear();
	if (process.platform === "win32") {
		for (const [pid, cleanup] of pending) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				/* already gone */
			}
			try {
				cleanup();
			} catch {
				/* best effort */
			}
		}
		return;
	}
	for (const pid of pending.keys()) {
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			/* already gone */
		}
	}
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + EXIT_TERM_WAIT_MS;
	for (;;) {
		for (const [pid, cleanup] of pending) {
			if (!serverGone(pid)) continue;
			pending.delete(pid);
			try {
				cleanup();
			} catch {
				/* best effort */
			}
		}
		if (pending.size === 0 || Date.now() >= deadline) return;
		Atomics.wait(sleeper, 0, 0, 25);
	}
}

function trackGroup(pid: number, cleanup: () => void): () => void {
	liveGroups.set(pid, cleanup);
	disposeExitHook ??= registerExitCleanup(terminateLiveGroupsSync);
	return () => {
		liveGroups.delete(pid);
		if (liveGroups.size === 0 && disposeExitHook) {
			disposeExitHook();
			disposeExitHook = undefined;
		}
	};
}

/** Test seam: how many server groups the exit hook would kill right now. */
export function liveServerGroupCount(): number {
	return liveGroups.size;
}

export class AcpConnection {
	#opts: AcpConnectionOptions;
	#untrack: (() => void) | undefined;
	#unregister: (() => void) | undefined;
	#child: ChildProcess | undefined;
	#rpc: JsonRpcSession | undefined;
	#stderrTail = "";
	#stagedHome: string | undefined;
	#usageSeen = false;
	/** Set ONLY by a parsed PromptResponse.usage; this gates estimate
	 *  suppression. #usageSeen stays diagnostic: any usage-shaped frame trips
	 *  it, and the connection outlives turns. */
	#exactUsageSeen = false;
	#exited = false;
	#killed = false;
	#suppressUpdates = false;
	#updateSessionId: string | null = null;
	/** Sessions this server process created or loaded and may reuse without session/load (issue #21). */
	#heldSessions = new Set<string>();
	agentInfo: Record<string, unknown> | undefined;
	/** Last known mode/model config echo from set_config_option results. */
	lastConfigOptions: unknown = undefined;
	/** Parked permission dialogs: each entry settles its own request as
	 *  cancelled. Cancellation and connection death drain the set. */
	#permissionPending = new Set<() => void>();
	/** allow_always / reject_always answers, keyed by toolCall kind|title for
	 *  the life of this connection: identical requests skip the dialog. */
	#permissionMemory = new Map<string, string>();

	constructor(opts: AcpConnectionOptions) {
		this.#opts = opts;
	}

	get alive(): boolean {
		return this.#child !== undefined && !this.#exited && !this.#killed;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get stderrTail(): string {
		// Redacted at the boundary: the raw tail stays internal, every consumer
		// (doctor display, driver exit logs, failure messages) sees redacted text.
		return redactText(this.#stderrTail);
	}

	/** Gate B watch: latched true once any session/update frame carried
	 *  usage/token fields. /agy doctor surfaces it the day upstream starts
	 *  sending token counts; silent until then. */
	get usageSeen(): boolean {
		return this.#usageSeen;
	}

	/** True once the server sent real per-turn usage (PromptResponse.usage). */
	get exactUsageSeen(): boolean {
		return this.#exactUsageSeen;
	}

	/** While true, session/update notifications are dropped: they are the
	 *  full-text history replay that precedes a session/load response, never
	 *  live generation (run 6). */
	set updateSuppression(flag: boolean) {
		this.#suppressUpdates = flag;
	}

	/** Spawn the server and perform the initialize handshake. Idempotent per
	 *  instance: call once. */
	async start(): Promise<void> {
		if (this.#child) return;
		const args = [...(this.#opts.binArgs ?? [])];
		if (this.#opts.isolateHome) {
			const homeOpts = typeof this.#opts.isolateHome === "object" ? this.#opts.isolateHome : {};
			const extraBlockedTools =
				typeof this.#opts.extraBlockedNativeTools === "function"
					? this.#opts.extraBlockedNativeTools()
					: this.#opts.extraBlockedNativeTools;
			this.#stagedHome = stageAgyHome({ ...homeOpts, extraBlockedTools });
			// Deliver this session's approval gate group into the staged home:
			// the ACP server honors hooks from config/hooks.json there (issue
			// #18). No-op when the gate is off. A merge failure must not leak
			// the staged home: release it and rethrow so the turn fails closed
			// the same way a spawn failure does.
			try {
				mergeGateGroupIntoAcpHome(this.#stagedHome);
			} catch (err) {
				this.#releaseHome();
				throw err;
			}
			args.push("--gemini-dir", this.#stagedHome);
		}
		let child: ChildProcess;
		try {
			child = spawn(this.#opts.bin, args, {
				cwd: this.#opts.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
				...(this.#opts.extraEnv ? { env: { ...process.env, ...this.#opts.extraEnv } } : {}),
			});
		} catch (err) {
			this.#releaseHome();
			throw err;
		}
		this.#child = child;
		if (child.pid) {
			// The needles guard the startup sweep against pid reuse: the live
			// command line must still carry the binary name and subcommand, and
			// our staged home when there is one (unique per spawn, so a reused
			// pid running some other agy never matches).
			this.#unregister = registerAcpProcess(child.pid, [
				path.basename(this.#opts.bin),
				...args.slice(0, 1).filter((a) => !a.startsWith("-")),
				...(this.#stagedHome ? [this.#stagedHome] : []),
			]);
			this.#untrack = trackGroup(child.pid, () => {
				this.#unregister?.();
				this.#releaseHome();
			});
		}
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		// Pipe failures arrive asynchronously as stream 'error' events; the sync
		// try/catch in #write cannot see them. Without this listener an EPIPE
		// (server died mid-handshake) is uncaught and kills pi.
		child.stdin?.on("error", (err) => {
			this.#opts.log("stdin-error", { message: redactText(err.message) });
			if (!this.#exited && !this.#killed) this.#finish(redactText(err.message));
		});

		const rpc = new JsonRpcSession({
			send: (frame) => this.#write(frame),
			onRequest: (method, params) => this.#onServerRequest(method, params),
			onNotification: (method, params) => this.#onNotification(method, params),
			onParseError: (line) => this.#opts.log("parse-error", { line }),
			onOverflow: (detail) => {
				// The session already aborted its pending requests with the typed
				// reason; finish so later events are ignored, then take the whole
				// process GROUP down: a flooder is broken or hostile, and the
				// binary may be a wrapper script with live descendants.
				this.#opts.log("frame-overflow", { detail });
				this.#finish(`stdout frame overflow: ${detail}`);
				const child = this.#child;
				try {
					if (child?.pid && process.platform !== "win32") {
						process.kill(-child.pid, "SIGKILL");
					} else {
						child?.kill("SIGKILL");
					}
				} catch {
					/* already gone */
				}
			},
		});
		this.#rpc = rpc;

		child.stdout?.on("data", (chunk: string) => rpc.feed(chunk));
		child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-8192);
		});
		child.on("error", (err) => {
			this.#opts.log("spawn-error", { message: redactText(err.message) });
			this.#finish(redactText(err.message));
		});
		child.on("exit", (code, signal) => {
			this.#opts.log("exit", { code: code ?? signal ?? "?" });
			// The reason rides into pending-request rejections, so it must be
			// redacted here (server stderr can carry auth material). When the
			// server dies with no output the exit code/signal is the only clue,
			// so it goes into the reason ahead of the stderr tail.
			const where = signal ? `signal ${signal}` : code !== null ? `code ${code}` : "";
			const tail = redactText(this.#stderrTail.trim());
			const detail = [where, tail || "process gone"].filter(Boolean).join(": ");
			this.#finish(detail, code, signal);
		});

		const result = (await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			},
			INIT_TIMEOUT_MS,
		)) as Record<string, unknown> | undefined;
		const info = result?.agentInfo;
		if (typeof info === "object" && info !== null) this.agentInfo = info as Record<string, unknown>;
		this.#opts.log("initialized", { version: this.serverVersion() });
	}

	serverVersion(): string | undefined {
		const v = this.agentInfo?.version;
		return typeof v === "string" ? v : undefined;
	}

	#sessionOpTimeoutMs(): number {
		const opt = this.#opts.sessionOpTimeoutMs;
		const resolved = typeof opt === "function" ? opt() : opt;
		return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0
			? resolved
			: SESSION_OP_TIMEOUT_MS;
	}

	async newSession(cwd: string): Promise<AcpSessionInfo> {
		const result = (await this.guarded(
			"session/new",
			{ cwd, mcpServers: this.#mcpServers() },
			this.#sessionOpTimeoutMs(),
		)) as Record<string, unknown>;
		const sessionId = result.sessionId;
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw new Error("ACP session/new returned no sessionId");
		}
		this.#updateSessionId = sessionId;
		this.#heldSessions.add(sessionId);
		this.lastConfigOptions = result.configOptions;
		return { sessionId };
	}

	/** Select a session this process already holds, without session/load.
	 *  Re-loading a held session restarts agy's update stream, and the old
	 *  stream's completion signal can land after the next session/prompt and
	 *  end it early with replayed history (agy 1.5.13, issue #21). */
	reuseSession(sessionId: string): boolean {
		if (!this.#heldSessions.has(sessionId)) return false;
		this.#updateSessionId = sessionId;
		return true;
	}

	/** Forget a held session after a failure; the next touch reloads it. */
	dropSession(sessionId: string): void {
		this.#heldSessions.delete(sessionId);
	}

	async loadSession(sessionId: string, cwd: string): Promise<void> {
		this.#updateSessionId = sessionId;
		this.updateSuppression = true;
		try {
			// History replay arrives as notifications BEFORE this resolves; the
			// suppression flag drops it (never live text).
			const result = (await this.request(
				"session/load",
				{ sessionId, cwd, mcpServers: this.#mcpServers() },
				this.#sessionOpTimeoutMs(),
			)) as Record<string, unknown> | undefined;
			this.lastConfigOptions = result?.configOptions;
			this.#heldSessions.add(sessionId);
		} finally {
			this.updateSuppression = false;
		}
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		const result = (await this.guarded(
			"session/set_config_option",
			{ sessionId, configId, value },
			this.#sessionOpTimeoutMs(),
		)) as Record<string, unknown> | undefined;
		this.lastConfigOptions = result?.configOptions;
	}

	/** No request timeout on purpose: the driver's overall/idle timers govern
	 *  the turn and fire abortAll on breach. */
	async prompt(
		sessionId: string,
		text: string,
		images: Array<{ data: string; mimeType: string }> = [],
		contextBlock?: { uri: string; text: string },
	): Promise<{ stopReason: string; usage?: AgyUsage }> {
		// Block order: images, then the embedded-context resource (pi-side
		// digest), then the text question last (it refers to everything before
		// it). Shapes per the ACP v1 content-block schema; embeddedContext is
		// advertised in promptCapabilities (verified run 5).
		const blocks: Array<Record<string, unknown>> = [
			...images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })),
		];
		if (contextBlock) {
			blocks.push({
				type: "resource",
				resource: {
					uri: contextBlock.uri,
					mimeType: "text/markdown",
					text: contextBlock.text,
				},
			});
		}
		blocks.push({ type: "text", text });
		const result = (await this.request("session/prompt", {
			sessionId,
			prompt: blocks,
		})) as Record<string, unknown> | undefined;
		const stopReason = result?.stopReason;
		if (typeof stopReason !== "string") {
			throw new Error("ACP session/prompt returned no stopReason");
		}
		// Exact PromptResponse.usage is distinct from context-window occupancy
		// updates; never infer token counts from {used,size}.
		const usage = parseAcpTurnUsage(result?.usage);
		if (usage) {
			this.#usageSeen = true;
			this.#exactUsageSeen = true;
		}
		return { stopReason, ...(usage ? { usage } : {}) };
	}

	cancel(sessionId: string): void {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		this.#rpc.notify("session/cancel", { sessionId });
		for (const cancel of [...this.#permissionPending]) cancel();
	}

	async closeSession(sessionId: string): Promise<void> {
		await this.guarded("session/close", { sessionId }, this.#sessionOpTimeoutMs());
	}

	/** Protocol-level permission answering: policy "auto" selects the first
	 *  allow option synchronously; "deny" consults the parked human handler
	 *  (#answerPermission) or fail-closes. See there for the full matrix. */
	#onServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === "session/request_permission") {
			return this.#answerPermission(params as AcpPermissionRequest);
		}
		// fs/* and terminal/* are declined: our client capabilities are off and
		// agy keeps executing its own tools (plan §8 capability posture).
		this.#opts.log("unsupported-server-request", { method });
		return Promise.reject(new Error(`client capability not enabled: ${method}`));
	}

	/** Answer session/request_permission. "auto" (skipPermissions turns)
	 *  selects the first allow option synchronously. Otherwise a wired handler
	 *  parks the request — the reply waits for the human — while every other
	 *  path fail-closes synchronously: no handler, esc, throw, timeout,
	 *  connection death. A chosen *_always option is remembered per connection
	 *  for identical later requests (same toolCall kind+title). */
	#answerPermission(params: AcpPermissionRequest): Promise<unknown> {
		const options = Array.isArray(params?.options) ? params.options : [];
		const allow = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
	const denyId = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("reject"))?.optionId;
		const policy = this.#opts.permissions?.() ?? "deny";
		if (policy === "auto") {
			const chosen = (allow ?? options[0])?.optionId;
			this.#opts.log("permission", { optionId: chosen, policy, tool: permissionToolIdentity(params) });
			return Promise.resolve({ outcome: { outcome: "selected", optionId: chosen } });
		}
		const handler = this.#opts.onPermissionRequest;
		// Headless (no UI to ask): answer now. Parking would hold the agy prompt
		// for the whole park budget with nobody able to answer.
		const headless = this.#opts.canPrompt ? !this.#opts.canPrompt() : false;
		if (!handler || headless) {
			this.#opts.log("permission", { optionId: denyId, policy: headless ? "headless-deny" : policy, tool: permissionToolIdentity(params) });
			return Promise.resolve(
				denyId !== undefined
					? { outcome: { outcome: "selected", optionId: denyId } }
					: { outcome: { outcome: "cancelled" } },
			);
		}
		// Always-memory needs a stable identity: the title. Without one, every
		// untitled call would collapse onto one key and inherit its answer.
		const memKey = params?.toolCall?.title ? `${params.toolCall.kind ?? ""}|${params.toolCall.title}` : undefined;
		const remembered = memKey !== undefined ? this.#permissionMemory.get(memKey) : undefined;
		if (remembered !== undefined && options.some((o) => o.optionId === remembered)) {
			this.#opts.log("permission", { optionId: remembered, policy: "memory", tool: permissionToolIdentity(params) });
			return Promise.resolve({ outcome: { outcome: "selected", optionId: remembered } });
		}
		const parkMs = this.#opts.permissionParkMs ?? PERMISSION_PARK_MS;
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const dialog = new AbortController();
			// First settle wins: a late dialog answer after a timeout/deny must
			// not re-log or record an always-memory from a dead request.
			let settled = false;
			const settle = (optionId: string | undefined, why: string): void => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this.#permissionPending.delete(settleCancel);
				// Dismiss the dialog when the request ended without the human
				// (cancel, timeout, death); a no-op once the dialog already closed.
				dialog.abort();
				this.#opts.log("permission", { optionId, policy: why, tool: permissionToolIdentity(params) });
				// undefined optionId (no reject option on the table) cancels
				// instead of selecting nothing.
				resolve(
					optionId !== undefined
						? { outcome: { outcome: "selected", optionId } }
						: { outcome: { outcome: "cancelled" } },
				);
			};
			const settleDeny = (): void => settle(denyId, "dialog-deny");
			const settleCancel = (): void => settle(undefined, "cancel");
			timer = setTimeout(() => {
				this.#opts.log("permission-timeout", { parkMs });
				settleDeny();
			}, parkMs);
			this.#permissionPending.add(settleCancel);
			Promise.resolve()
				.then(() => handler(params, dialog.signal))
				.then((picked) => {
					if (settled) return;
					const chosen = picked != null ? options.find((o) => o.optionId === picked) : undefined;
					if (!chosen?.optionId) {
						settle(denyId, "dialog-deny");
						return;
					}
					if (chosen.kind === "allow_always" || chosen.kind === "reject_always") {
						if (memKey !== undefined) this.#permissionMemory.set(memKey, chosen.optionId);
					}
					settle(chosen.optionId, "dialog");
				})
				.catch((err: unknown) => {
					this.#opts.log("permission-error", { message: err instanceof Error ? err.message : String(err) });
					settle(denyId, "dialog-error");
				});
		});
	}

	#onNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			// Latched before the suppression gate: history-replay frames are the
			// server's payloads too, and they are the cheapest signal source.
			if (!this.#usageSeen && frameCarriesUsage(params)) this.#usageSeen = true;
			if (this.#suppressUpdates) return; // load replay: history, not live text
			const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
			const sessionId = typeof p.sessionId === "string" ? p.sessionId : this.#updateSessionId;
			this.#opts.onUpdate(sessionId, p.update);
			return;
		}
		if (method === "auth_required") {
			this.#opts.log("auth-required", params);
			return;
		}
		this.#opts.log("notification", { method });
	}

	/** Wrap a request: -32000 family becomes AcpAuthError with the remediation
	 *  the server provided. */
	private async guarded(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		return await this.request(method, params, timeoutMs);
	}

	async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		try {
			return await this.#rpc.request(method, params, timeoutMs);
		} catch (err) {
			if (err instanceof JsonRpcTimeoutError) {
				this.#opts.log("session-op-timeout", { method, timeoutMs: err.timeoutMs });
			}
			throw translateError(method, err);
		}
	}

	#mcpServers(): AcpMcpServer[] {
		try {
			return this.#opts.mcpServers?.() ?? [];
		} catch {
			return [];
		}
	}

	#write(frame: string): void {
		const stdin = this.#child?.stdin;
		if (!stdin || !stdin.writable || this.#exited) {
			this.abortAll("connection closed");
			return;
		}
		try {
			stdin.write(frame + "\n");
		} catch (err) {
			this.#opts.log("write-failed", { message: err instanceof Error ? err.message : String(err) });
			this.abortAll("connection closed");
		}
	}

	/** Gate D teardown: reject every pending request, then kill the process.
	 *  Nothing is ever written to the dying transport; no promise survives. */
	abortAll(reason: string): void {
		this.#rpc?.abortAll(reason);
	}
	kill(): void {
		if (this.#killed) return;
		this.#killed = true;
		this.abortAll("connection killed");
		const child = this.#child;
		if (!child || this.#exited) return;
		this.#opts.log("kill", { pid: child.pid ?? "?" });
		try {
			if (child.pid && process.platform !== "win32") {
				process.kill(-child.pid, "SIGTERM");
				// unref: a quitting pi must not wait on this timer (the exit hook
				// SIGKILLs a group that is still tracked). Cleared once the child exits.
				this.#killTimer = setTimeout(() => {
					this.#killTimer = undefined;
					try {
						if (!this.#exited && child.pid) process.kill(-child.pid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}, 750);
				this.#killTimer.unref?.();
			} else {
				child.kill("SIGTERM");
			}
		} catch {
			/* already gone */
		}
	}

	#finish(reason: string, code: number | null = null, signal: NodeJS.Signals | null = null): void {
		if (this.#exited) return;
		this.#exited = true;
		if (this.#killTimer) clearTimeout(this.#killTimer);
		this.#killTimer = undefined;
		this.#untrack?.();
		this.#unregister?.();
		this.#untrack = this.#unregister = undefined;
		// Pending permission dialogs must not outlive the connection: cancel them
		// so their replies race the teardown instead of hanging the server.
		const pendings = [...this.#permissionPending];
		this.#permissionPending.clear();
		for (const deny of pendings) deny();
		this.abortAll(`connection exited: ${reason || "process gone"}`);
		this.#releaseHome();
		this.#opts.onExit({ code, signal, stderrTail: redactText(this.#stderrTail) });
	}

	#killTimer: ReturnType<typeof setTimeout> | undefined;

	#releaseHome(): void {
		if (this.#stagedHome) removeStagedAgyHome(this.#stagedHome);
		this.#stagedHome = undefined;
	}
}

/** ACP's optional (unstable) per-turn PromptResponse.usage, not the
 *  session/usage_update context-window occupancy notification. */
export function parseAcpTurnUsage(value: unknown): AgyUsage | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const u = value as Record<string, unknown>;
	const count = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
	const input = count(u.inputTokens);
	const output = count(u.outputTokens);
	const total = count(u.totalTokens);
	const thought = count(u.thoughtTokens);
	const cacheRead = count(u.cachedReadTokens);
	if (input === undefined || output === undefined || total === undefined) return undefined;
	return {
		input_tokens: input,
		output_tokens: output,
		total_tokens: total,
		...(thought === undefined ? {} : { thinking_tokens: thought }),
		...(cacheRead === undefined ? {} : { cache_read_tokens: cacheRead }),
	};
}

export function translateError(method: string, err: unknown): Error {
	if (err instanceof AcpAuthError) return err;
	if (err instanceof JsonRpcTimeoutError) {
		if (method === "session/new" || method === "session/load") {
			const hint = "initialize succeeded, so agy acp is running; check network/proxy reachability to Google APIs or agy sign-in";
			if (err.message.includes(hint)) return err;
			return new JsonRpcTimeoutError(err.method, err.timeoutMs, `${err.message} (${hint})`);
		}
		return err;
	}
	if (err instanceof JsonRpcResponseError) {
		if (isAgyAuthError(err)) {
			return new AcpAuthError(AGY_SIGN_IN_INSTRUCTION);
		}
		// Typed protocol errors survive: callers inspect .code for parameter
		// and capability failures. The method prefix is lost — describe()
		// callers that need it log the method at the call site.
		return err;
	}
	if (err instanceof Error) return err;
	return new Error(`ACP ${method} failed: ${String(err)}`);
}
