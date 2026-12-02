// Live ACP model discovery and refresh coordinator for `agy acp`.
//
// Probes `agy acp --stdio --include-default-customizations=false` (`initialize`
// + `session/new`), parses `configOptions` + `models.availableModels` +
// `promptCapabilities`, persists the versioned cache, and kills the child
// process group cleanly in `finally` so no `agy acp` process is ever orphaned.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { VERSION as PI_VERSION, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { registerAcpProcess } from "./acp/process-registry.js";
import { isAgyInstalled } from "./agy-install.js";
import {
	AgyAuthRequiredError,
	AuthNoticeGate,
	formatAgyAuthError,
	isAgyAuthError,
	toAgyAuthError,
} from "./auth.js";
import { registerExitCleanup } from "./mcp-server.js";
import {
	getModelCacheTtlMs,
	isModelCacheFresh,
	modelCachePath,
	readModelCache,
	writeModelCache,
} from "./model-cache.js";
import {
	DEFAULT_PROMPT_CAPABILITIES,
	parseAcpCatalog,
	toProviderModelConfig,
	type AcpInitializeResult,
	type AcpSessionNewResult,
	type AgyModelEntry,
	type AgyPromptCapabilities,
	type ParsedAcpCatalog,
} from "./models.js";

const DEFAULT_DISCOVERY_TIMEOUT_MS = 12_000;
/** Tighter startup budget for first-ever cold discovery so an offline or slow
 *  network never stalls Pi startup for 12s. */
export const DEFAULT_COLD_DISCOVERY_TIMEOUT_MS = 4_000;
const SESSION_CLOSE_BUDGET_MS = 400;
const KILL_ESCALATION_MS = 300;
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

export const DEFAULT_ACP_DISCOVERY_ARGS: readonly string[] = [
	"acp",
	"--stdio",
	"--include-default-customizations=false",
	"--disable-telemetry",
];

export interface AcpDiscoveryOptions {
	binary: string;
	binArgs?: readonly string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	signal?: AbortSignal;
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

export type CatalogSource = "none" | "cache" | "live" | "cache-fallback";

export interface AgyModelCatalogOptions {
	binary: string;
	binArgs?: readonly string[];
	cwd?: string;
	cachePath?: string;
	ttlMs?: number;
	timeoutMs?: number;
	coldTimeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	isInstalled?: (binary: string) => boolean;
	discover?: (opts: AcpDiscoveryOptions) => Promise<ParsedAcpCatalog>;
	/** Return `false` when no live UI displayed the message so `AuthNoticeGate`
	 *  stays armed for `session_start`'s `flushPendingAuthError`. */
	onAuthError?: (message: string) => unknown;
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

export interface AgyModelCatalog {
	/** Live mutable entry array shared with `createStreamSimple` and `/agy`.
	 *  Updated in-place on refresh so newly discovered models work without a Pi restart. */
	readonly entries: AgyModelEntry[];
	readonly promptCapabilities: AgyPromptCapabilities;
	readonly agentVersion: string | undefined;
	readonly source: CatalogSource;
	readonly lastAuthError: string | null;
	/** Load disk cache synchronously (< 1 ms) if present; on a true cold start
	 *  with no cache, run one ACP discovery probe unless offline or uninstalled. */
	loadInitial(): Promise<AgyModelEntry[]>;
	/** Refresh catalog, respecting cache freshness unless `force` is true. */
	refresh(opts?: { force?: boolean; allowNetwork?: boolean; signal?: AbortSignal }): Promise<ProviderModelConfig[]>;
	/** Pi `ProviderConfigInput.refreshModels` adapter. */
	refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
	/** Current models projected to Pi's provider model config shape. */
	toProviderModels(): ProviderModelConfig[];
	/** Human-readable status for `/agy` and `/agy doctor`. */
	statusSummary(): string;
	/** Re-emit a pending auth error once UI becomes available (e.g. session_start). */
	flushPendingAuthError(notify: (message: string) => unknown): boolean;
}

function makeAbortError(): Error {
	const err = new Error("ACP model discovery aborted");
	err.name = "AbortError";
	return err;
}

function killChildProcessGroup(proc: ChildProcess): void {
	if (proc.pid == null) return;
	const pid = proc.pid;
	const killSignal = (sig: NodeJS.Signals) => {
		if (process.platform !== "win32") {
			try {
				process.kill(-pid, sig);
				return;
			} catch {
				/* fall through to direct kill */
			}
		}
		try {
			proc.kill(sig);
		} catch {
			/* already gone */
		}
	};

	killSignal("SIGTERM");
	const timer = setTimeout(() => {
		if (proc.exitCode === null && proc.signalCode === null) {
			killSignal("SIGKILL");
		}
	}, KILL_ESCALATION_MS);
	timer.unref();
}

interface PendingRpc {
	method: string;
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Spawn a short-lived `agy acp` process, call `initialize` + `session/new`,
 *  parse `configOptions` + `models.availableModels` + `promptCapabilities`,
 *  and always terminate the child process group before returning. */
export async function discoverAgyCatalogViaAcp(options: AcpDiscoveryOptions): Promise<ParsedAcpCatalog> {
	if (options.signal?.aborted) {
		throw makeAbortError();
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
	const binArgs = [...(options.binArgs ?? DEFAULT_ACP_DISCOVERY_ARGS)];
	// Run discovery in a neutral temp cwd unless explicitly overridden so agy
	// never indexes or creates a conversation in the user's project workspace.
	let ownedTempCwd: string | undefined;
	const cwd = options.cwd ?? (ownedTempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-probe-")));
	const cleanupTempCwd = () => {
		if (!ownedTempCwd) return;
		const dir = ownedTempCwd;
		ownedTempCwd = undefined;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	};

	let proc: ChildProcess;
	try {
		proc = spawn(options.binary, binArgs, {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
			env: options.env ?? process.env,
		});
	} catch (err) {
		cleanupTempCwd();
		throw err;
	}

	let unregisterPid: (() => void) | undefined;
	let unregisterExit: (() => void) | undefined;
	const releaseProcessGuards = () => {
		unregisterExit?.();
		unregisterExit = undefined;
		unregisterPid?.();
		unregisterPid = undefined;
	};
	if (proc.pid != null) {
		const childPid = proc.pid;
		unregisterPid = registerAcpProcess(childPid, [
			path.basename(options.binary),
			...binArgs.slice(0, 1).filter((a) => !a.startsWith("-")),
		]);
		unregisterExit = registerExitCleanup(() => {
			try {
				process.kill(process.platform === "win32" ? childPid : -childPid, "SIGKILL");
			} catch {
				/* already gone */
			}
			unregisterPid?.();
			cleanupTempCwd();
		});
	}

	let nextId = 1;
	let stdoutBuf = "";
	let stderrTail = "";
	let closed = false;
	const pending = new Map<number, PendingRpc>();

	const rejectAll = (err: Error) => {
		for (const [, entry] of pending) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		pending.clear();
	};

	const onAbort = () => {
		rejectAll(makeAbortError());
		killChildProcessGroup(proc);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	proc.stdout?.setEncoding("utf8");
	proc.stderr?.setEncoding("utf8");
	// Pipe failures (e.g. EPIPE when agy exits before stdin flushes) arrive
	// asynchronously as 'error' events on proc.stdin. Without this listener
	// Node throws an uncaught exception and crashes Pi.
	proc.stdin?.on("error", (err) => {
		rejectAll(err instanceof Error ? err : new Error(String(err)));
	});
	proc.stdout?.on("error", (err) => {
		rejectAll(err instanceof Error ? err : new Error(String(err)));
	});
	proc.stderr?.on("error", () => {
		/* best effort */
	});
	proc.stderr?.on("data", (chunk: string) => {
		stderrTail = (stderrTail + chunk).slice(-4096);
	});
	proc.stdout?.on("data", (chunk: string) => {
		stdoutBuf += chunk;
		if (stdoutBuf.length > MAX_LINE_BUFFER_BYTES) {
			rejectAll(new Error("ACP discovery stdout buffer exceeded limit"));
			killChildProcessGroup(proc);
			return;
		}
		let nl: number;
		while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
			const line = stdoutBuf.slice(0, nl).trim();
			stdoutBuf = stdoutBuf.slice(nl + 1);
			if (!line) continue;
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const id = typeof msg.id === "number" ? msg.id : undefined;
			if (id === undefined || !pending.has(id)) continue;
			const req = pending.get(id)!;
			pending.delete(id);
			clearTimeout(req.timer);

			if (msg.error !== undefined) {
				const authErr = toAgyAuthError(msg.error, req.method);
				if (authErr) {
					req.reject(authErr);
				} else {
					const errObj = msg.error as { code?: unknown; message?: unknown };
					req.reject(
						new Error(
							`ACP ${req.method} error (${String(errObj.code ?? "unknown")}): ${String(errObj.message ?? "unknown error")}`,
						),
					);
				}
			} else {
				req.resolve(msg.result);
			}
		}
	});

	proc.on("error", (err) => {
		rejectAll(err instanceof Error ? err : new Error(String(err)));
	});
	proc.on("exit", (code, signal) => {
		closed = true;
		releaseProcessGuards();
		const detail = stderrTail.trim();
		rejectAll(
			new Error(
				`agy acp exited during model discovery (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`,
			),
		);
	});

	const request = (method: string, params: Record<string, unknown>, reqTimeoutMs: number): Promise<unknown> => {
		if (options.signal?.aborted) return Promise.reject(makeAbortError());
		if (closed || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
			return Promise.reject(new Error(`agy acp already exited before ${method}`));
		}
		const id = nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`ACP ${method} timed out after ${reqTimeoutMs}ms`));
			}, reqTimeoutMs);
			timer.unref();
			pending.set(id, { method, resolve, reject, timer });
			try {
				proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (writeErr) => {
					if (!writeErr) return;
					const req = pending.get(id);
					if (!req) return;
					pending.delete(id);
					clearTimeout(req.timer);
					req.reject(writeErr);
				});
			} catch (err) {
				pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	};

	const startedAt = Date.now();
	const remainingMs = () => Math.max(500, timeoutMs - (Date.now() - startedAt));

	let sessionId: string | undefined;
	try {
		const initResult = (await request(
			"initialize",
			{
				protocolVersion: 1,
				clientInfo: { name: "pi", version: PI_VERSION || "unknown" },
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
			},
			remainingMs(),
		)) as AcpInitializeResult | undefined;

		const sessionNewResult = (await request(
			"session/new",
			{ cwd, mcpServers: [] },
			remainingMs(),
		)) as AcpSessionNewResult | undefined;

		if (typeof sessionNewResult?.sessionId === "string" && sessionNewResult.sessionId.length > 0) {
			sessionId = sessionNewResult.sessionId;
		}

		const catalog = parseAcpCatalog(initResult, sessionNewResult);
		options.log?.(
			"models-discovered",
			{ count: catalog.entries.length, agentVersion: catalog.agentVersion, image: catalog.promptCapabilities.image },
			"debug",
		);
		return catalog;
	} finally {
		if (sessionId && !closed && !options.signal?.aborted) {
			await request("session/close", { sessionId }, SESSION_CLOSE_BUDGET_MS).catch(() => {
				/* best effort */
			});
		}
		options.signal?.removeEventListener("abort", onAbort);
		rejectAll(new Error("ACP discovery finished"));
		try {
			proc.stdin?.end();
		} catch {
			/* ignore */
		}
		killChildProcessGroup(proc);
		releaseProcessGuards();
		cleanupTempCwd();
	}
}

/** Create the live model catalog coordinator for the `agy` Pi provider. */
export function createAgyModelCatalog(options: AgyModelCatalogOptions): AgyModelCatalog {
	const cachePath = options.cachePath ?? modelCachePath();
	const env = options.env ?? process.env;
	const now = options.now ?? (() => Date.now());
	const isInstalled = options.isInstalled ?? ((bin) => isAgyInstalled(bin, env));
	const discover = options.discover ?? discoverAgyCatalogViaAcp;
	const authGate = new AuthNoticeGate();

	const entries: AgyModelEntry[] = [];
	let promptCapabilities: AgyPromptCapabilities = { ...DEFAULT_PROMPT_CAPABILITIES };
	let agentVersion: string | undefined;
	let source: CatalogSource = "none";
	let lastAuthError: string | null = null;
	let cacheFetchedAt: number | null = null;
	let inFlight: Promise<ProviderModelConfig[]> | null = null;

	const replaceEntries = (next: readonly AgyModelEntry[]) => {
		entries.splice(0, entries.length, ...next);
	};

	const toProviderModels = (): ProviderModelConfig[] =>
		entries.map((entry) => toProviderModelConfig(entry, promptCapabilities));

	const loadFromDiskCache = (): boolean => {
		const cached = readModelCache(cachePath, { now: now(), env });
		if (!cached) return false;
		replaceEntries(cached.entries);
		promptCapabilities = { ...cached.promptCapabilities };
		agentVersion = cached.agentVersion;
		cacheFetchedAt = cached.fetchedAt;
		if (source === "none") source = "cache";
		return true;
	};

	const effectiveTtlMs = () => options.ttlMs ?? getModelCacheTtlMs(env);

	const runDiscovery = async (signal?: AbortSignal, timeoutOverrideMs?: number): Promise<ProviderModelConfig[]> => {
		try {
			const parsed = await discover({
				binary: options.binary,
				binArgs: options.binArgs,
				cwd: options.cwd,
				env,
				timeoutMs: timeoutOverrideMs ?? options.timeoutMs,
				signal,
				log: options.log,
			});
			if (parsed.entries.length > 0) {
				replaceEntries(parsed.entries);
				promptCapabilities = { ...parsed.promptCapabilities };
				agentVersion = parsed.agentVersion;
				source = "live";
				lastAuthError = null;
				authGate.reset();
				const fetchedAt = now();
				cacheFetchedAt = fetchedAt;
				writeModelCache(
					{
						fetchedAt,
						agentVersion: parsed.agentVersion,
						promptCapabilities: parsed.promptCapabilities,
						entries: parsed.entries,
					},
					cachePath,
					{ env },
				);
			}
			return toProviderModels();
		} catch (err) {
			if (isAgyAuthError(err)) {
				const message = formatAgyAuthError(err);
				lastAuthError = message;
				options.log?.("models-auth-required", { message }, "warn");
				if (options.onAuthError) {
					authGate.report(message, options.onAuthError);
				}
				// Fall back to cache when available so the picker stays populated.
				if (entries.length === 0) {
					loadFromDiskCache();
				}
				if (entries.length > 0) {
					source = "cache-fallback";
				}
				return toProviderModels();
			}
			const aborted = signal?.aborted || (err instanceof Error && err.name === "AbortError");
			options.log?.(
				aborted ? "models-discovery-aborted" : "models-discovery-failed",
				{ error: err instanceof Error ? err.message : String(err) },
				aborted ? "debug" : "warn",
			);
			if (entries.length === 0) {
				loadFromDiskCache();
			}
			if (entries.length > 0 && source !== "live") {
				source = "cache-fallback";
			}
			return toProviderModels();
		}
	};

	const refresh = async (
		opts: { force?: boolean; allowNetwork?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<ProviderModelConfig[]> => {
		const allowNetwork = opts.allowNetwork ?? true;
		const force = opts.force ?? false;

		if (entries.length === 0) {
			loadFromDiskCache();
		}

		if (!allowNetwork) {
			return toProviderModels();
		}

		if (!force && entries.length > 0 && cacheFetchedAt !== null) {
			if (isModelCacheFresh({ fetchedAt: cacheFetchedAt }, now(), effectiveTtlMs())) {
				return toProviderModels();
			}
		}

		if (inFlight && !force) {
			return inFlight;
		}

		const pendingRun = runDiscovery(opts.signal, opts.timeoutMs).finally(() => {
			if (inFlight === pendingRun) inFlight = null;
		});
		inFlight = pendingRun;
		return pendingRun;
	};

	const loadInitial = async (): Promise<AgyModelEntry[]> => {
		// Warm start (fresh or stale cache): synchronous read (< 1 ms), zero agy spawn.
		if (loadFromDiskCache()) {
			return entries;
		}
		// Cold start (no cache on disk): skip spawn when offline or agy not installed.
		if (env.PI_OFFLINE !== undefined || !isInstalled(options.binary)) {
			return entries;
		}
		// First-ever run with no cache: populate once with a tight 4s startup
		// bound so interactive /model, --list-models, and --model agy/<id> work
		// without a Pi restart while never stalling startup for 12s offline.
		const coldTimeoutMs = options.coldTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_DISCOVERY_TIMEOUT_MS;
		await refresh({ force: true, allowNetwork: true, timeoutMs: coldTimeoutMs });
		return entries;
	};

	const refreshModels = (context: RefreshModelsContext): Promise<ProviderModelConfig[]> =>
		refresh({
			force: context.force,
			allowNetwork: context.allowNetwork,
			signal: context.signal,
		});

	const statusSummary = (): string => {
		if (entries.length === 0) {
			if (lastAuthError) return "0 (auth required: run `agy` to sign in)";
			return "0 (not discovered yet; run /agy refresh)";
		}
		if (source === "live") return `${entries.length} live (ACP)`;
		if (source === "cache-fallback") {
			return lastAuthError
				? `${entries.length} cached (auth required: run \`agy\` to sign in)`
				: `${entries.length} cached (refresh failed)`;
		}
		return `${entries.length} cached (ACP)`;
	};

	const flushPendingAuthError = (notify: (message: string) => unknown): boolean => {
		if (!lastAuthError) return false;
		return authGate.report(lastAuthError, notify);
	};

	return {
		entries,
		get promptCapabilities() {
			return promptCapabilities;
		},
		get agentVersion() {
			return agentVersion;
		},
		get source() {
			return source;
		},
		get lastAuthError() {
			return lastAuthError;
		},
		loadInitial,
		refresh,
		refreshModels,
		toProviderModels,
		statusSummary,
		flushPendingAuthError,
	};
}

export { AgyAuthRequiredError };
