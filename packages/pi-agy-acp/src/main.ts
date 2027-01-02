// pi-agy-acp - extension entry point.
//
// Registers Antigravity models (via `agy acp`) as the `agy` provider so they
// show up in Pi's /model picker. Pi routes each turn through streamSimple,
// which feeds the `agy acp` driver and streams the agent text back into Pi.
// Pi's own tools reach agy through the loopback MCP bridge: a bridge call
// parks, Pi runs the real tool, and the result completes the parked call.
//
// /agy command: runtime config surface (mode, permissions, bridge tools,
// digest, system prompt) plus doctor, auth instructions, tasks, artifacts and
// session clear. Config persists to <agentDir>/pi-agy-acp/config.json
// so toggles survive restarts.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionUIContext,
	createBashToolDefinition,
	createEditToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { DIALOG_OPTIONS, DialogMenu, dialogBlocked, type DialogRow } from "./dialogs/index.js";
import type { AgyModelEntry } from "./models.js";
import { createAgyModelCatalog, type AgyModelCatalog } from "./model-discovery.js";
import { formatAgyAuthError } from "./auth.js";
import type { SessionStore } from "./sessions.js";
import {
	APPROVAL_PARK_MS,
	POLL_TOOL_NAME,
	ToolRoundTrips,
createStreamSimple,
	defaultEscalateAfterMs,
	formatEscalatedAck,
	answerPoll,
	rotateSessionOnCompaction,
	sessionKey,
	type NativeDisplayEvent,
} from "./provider.js";
import { handoffToast } from "./handoff-toast.js";
import { collectNativeFileOps } from "./native-fileops.js";
import { preemptParkedTurnForCompaction } from "./compaction-preempt.js";
import { PollRunFolder, type PollRunData } from "./poll-fold.js";
import {
	createShadowTool,
	gateShadowsNotOwned,
	stripMarkerFields,
	bashSettingsOptions,
	type AnyToolDefinition,
	type GatePolicy,
} from "./approval-gate.js";
import { detectPermissionGateExtensions, resolveGateMode } from "./approval-detect.js";
import { hookScriptSource, removeGateHooks, stageGateHooks, sweepWorkspaceGateGroups } from "./approval-hook.js";
import { AcpDriver } from "./acp/driver.js";
import { extraBlockedNativeToolsForPi, sweepStagedAgyHomes } from "./acp/home.js";
import { sweepOrphanAcpProcesses } from "./acp/process-registry.js";
import { agyAuthenticationMessage, agyMissingMessage, isAgyInstalled } from "./agy-install.js";
import { createAgySetupOffer } from "./agy-setup.js";
import { ensureQueuedMessagesDefaults } from "./queued-messages.js";
import type { TurnDriver, TurnOutcome } from "./driver-types.js";
import { configPath, configWarningsMessage, loadConfig, logsDir, MAX_TURN_CAP_MIN, parseCapMinutes, saveConfig, type AcpConfig, type AgyMode, type BridgeTools } from "./config.js";
import { agyVersionVerdict, agyUpdateMessage, checkAgyCliVersion, describeAgyVersionCheck, MIN_AGY_ACP_VERSION } from "./agy-version.js";
import { formatSubagentRoster, SubagentRoster } from "./subagent-roster.js";
import { spawn } from "node:child_process";
import { fetchAgyQuota, formatAgyQuotaReport } from "./usage.js";
import { artifactOpenCommand, listAgyArtifacts } from "./artifacts.js";
import { showArtifactsBrowser } from "./artifacts-ui.js";
import { FAIL_REASON_SHUTDOWN, FAIL_REASON_TURN_END, isRoutineParkReason } from "./park-reasons.js";
import { warnToastText } from "./warn-toast.js";
import { listAgyTasks, parseTasksArgs, tailAgyTaskLog } from "./tasks.js";
import { showTasksBrowser } from "./tasks-ui.js";
import { agyConversationDir } from "./agy-paths.js";
import { armBackgroundWatch, rearmPlansFromEntries, type BackgroundWatchEntry, type BackgroundWatchHandle } from "./background-watch.js";
import { redactText } from "./redact.js";
import { createDailyLogger, type DailyLogger } from "./daily-log.js";
import { bridgeMcpConfigDir, sweepStaleBridgeDirs, TOKEN_HEADER } from "./mcp-server.js";
import {
	approvalHookScriptPath,
	bridgeRealm,
	liveSessionId,
	type BridgeEndpoint,
	type RealmSession,
} from "./runtime.js";
import {
	ACTIVATE_SKILL_TOOL_NAME,
	findSkillByName,
	readSkillBody,
	scanSkills,
	type SkillLite,
} from "./skills.js";
import {
	CALL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	bridgeCallToolDef,
	bridgeToolInfoDef,
	bridgedPiTools,
	formatBridgeToolInfo,
	parseBridgeCallRequest,
	partitionBridgeTools,
	codemodeCatalog,
	serializeToolSchema,
} from "./bridge-catalog.js";
import { withDialogLock } from "./dialog-lock.js";
import { installReplayLifecycle, type ReplayLifecycle } from "./replay/lifecycle.js";
import { registerAgyReplay } from "./replay/register.js";

function resolveAgyBinary(): string {
	return process.env.AGY_BIN || "agy";
}

export default async function (pi: ExtensionAPI): Promise<void> {
	// Per-factory UI reference so child session_shutdown never clears the
	// parent's UI context.
	let activeUi: ExtensionUIContext | null = null;
	ensureQueuedMessagesDefaults({ onlyIfDirExists: true });

	const binary = resolveAgyBinary();

	// Live ACP model catalog backed by the on-disk cache (<agentDir>/pi-agy-acp/
	// models-cache.json). Warm boots read the cache synchronously (< 1 ms) and
	// never spawn agy at startup; stale caches refresh asynchronously through
	// Pi's `refreshModels` hook. First run with no cache probes `agy acp` once
	// so both interactive `/model` and CLI `--model` / `--list-models` work
	// without a Pi restart. No hardcoded model list exists in code.
	let fileLogRef: DailyLogger | null = null;
	const modelCatalog = createAgyModelCatalog({
		binary,
		onAuthError: (message) => {
			if (!activeUi) return false;
			activeUi.notify(message, "error");
			return true;
		},
		log: (event, data, level) => fileLogRef?.log(event, data, level),
	});
	await modelCatalog.loadInitial();
	const entries: AgyModelEntry[] = modelCatalog.entries;

	// failAll reasons the bridge treats as routine (turn end / shutdown
	// sweep), not faults. Shared by the emitters below and the mcpLog
	// classifier so the substring match cannot drift from the text.
	/** A park that fails because the turn ended, the session shut down or the user
	 *  aborted is routine, not a fault: debug tier, no toast. */
	const isRoutinePark = (d: unknown): boolean => isRoutineParkReason(String((d as { reason?: unknown } | undefined)?.reason ?? ""));

	// Daily file log: every sink below feeds <configRoot>/extensions-data/
	// iurysza/pi-agy-acp/logs/<YYYY-MM-DD>.ndjson, where
	// configRoot is dirname(getAgentDir()) (see
	// src/daily-log.ts). Fire-and-forget, secrets redacted, old days pruned.
	// Support flow: "attach the last days' files from that dir".
	const fileLog = createDailyLogger({ dir: logsDir() });
	fileLogRef = fileLog;
	// Warn tier = user-facing: the default file log keeps ONLY errors (zero
	// routine disk traffic), so a warn that never reaches the UI is lost.
	// Allow-listed warns toast here instead (others are internal detail);
	// AGY_DEBUG=1 restores the full file trail. Silent exceptions: deliberate aborts (pi already shows
	// "Operation aborted") and connection exits (the turn's own error block
	// carries real crashes). call-tool-fail needs no exclusion here: its tier
	// is debug or error, never warn. No UI (headless): warn text falls back
	// to stderr.
	const rawFileLog = fileLog.log.bind(fileLog);
	fileLog.log = (event, data, level) => {
		rawFileLog(event, data, level);
		if (level !== "warn") return;
		const text = warnToastText(event, data);
		if (text === undefined) return;
		if (activeUi) activeUi.notify(text, "warning");
		else console.error(`[pi-agy-acp] ${text}`);
	};
	fileLog.log(
		"extension-load",
		{ models: entries.length, source: modelCatalog.source, bridge: loadConfig().bridgeTools },
		"info",
	);

	const realm = bridgeRealm();
	const store = realm.store;
	// MCP bridge handle, declared early: the ACP engine reads the bridge port
	// at session/new / session/load time.
	let mcpHandle: BridgeEndpoint | null = null;
	let currentSessionManager: unknown;
	let lastConversationId: string | undefined;
	let realmSession: RealmSession | null = null;
	// Session-only visibility overrides; never change either application's MCP config.
	const hiddenBridgeTools = new Set<string>();
	const getBridgeTools = () => {
		const cfg = loadConfig();
		return bridgedPiTools(pi.getAllTools(), pi.getActiveTools(), cfg.bridgeTools, hiddenBridgeTools, {
			includeBuiltins: cfg.bridgeBuiltins,
		});
	};
	// Staged gate hooks do not stop agy's own request_permission path, so when
	// true the ACP driver stops letting skipPermissions auto-allow it.
	let gateActive = false;
	// Set while a required approval gate is not staged; provider turns are
	// refused until the shadows are registered (fail closed).
	let gateUnavailable: string | undefined;
let agySetupOffer: (() => Promise<void>) | null = null;
	let agyMissingWarned = false;
	let agyVersionWarned = false;
	let agyVersionMessage = "";
	const acpFailures = new Set([
		"start-failed", "spawn-error", "parse-error", "write-failed",
		"mode-apply-failed", "timeout", "stall", "auth-required",
		"session-load-failed-creating-fresh", "connection-exited", "cancel-failed",
		"unsupported-server-request", "session-op-timeout", "session-new-retry",
	]);
	const acpLog = (msg: string, data?: unknown): void => {
		const expectedExit =
			msg === "connection-exited" &&
			(data as { expected?: boolean } | undefined)?.expected === true;
		const level = expectedExit ? "debug" : acpFailures.has(msg) ? "warn" : msg === "turn-start" ? "info" : "debug";
		fileLog.log(msg, data, level);
	};
	const acpDriver = new AcpDriver({
		bin: binary,
		binArgs: ["acp", "--include-default-customizations=false"],
		isolateHome: true,
		extraBlockedNativeTools: () => {
			try {
				return extraBlockedNativeToolsForPi(pi.getActiveTools());
			} catch {
				return [];
			}
		},
		// Resolved per turn: /agy and AGY_USAGE_ESTIMATE changes apply without
		// a restart. Without this the driver defaults to "estimate" and the
		// config knob (incl. "off") is dead.
		usageEstimate: () => loadConfig().acp.usageEstimate,
		sessionOpTimeoutMs: () => loadConfig().acp.sessionTimeoutMs,
		sessionRetryOnTimeout: () => loadConfig().acp.sessionRetryOnTimeout,
		// ACP request_permission parity with the approval gate: with the gate
		// off, skipPermissions turns auto-allow in the driver. With the gate
		// staged (gateActive) skipPermissions never applies, because the hook
		// does not stop agy's own permission path: approvals.mode allow
		// answers allow, deny answers deny, everything else opens a dialog
		// (esc and headless deny fail-closed) under the shared dialog lock.
		permissionPolicy: () => (loadConfig().approvals.mode === "allow" ? "auto" : "deny"),
		gateActive: () => gateActive,
		// Print mode and RPC without UI have no activeUi: request_permission then
		// fails closed at once in the connection (no park, no idle wait).
		interactive: () => activeUi !== null && loadConfig().approvals.mode !== "deny",
		onPermissionRequest: async (req, signal) => {
			const ui = activeUi;
			if (loadConfig().approvals.mode === "deny" || !ui || signal.aborted) return undefined;
			return await withDialogLock(async () => {
				// Queued behind another dialog while the request was cancelled
				// (Esc, park timeout): do not open a dialog nobody waits for.
				if (signal.aborted) return undefined;
				// ui.select returns the label string, so duplicate names would map to the
				// first option. Make labels unique and resolve the pick by index.
				const seen = new Map<string, number>();
				const labels = req.options.map((o) => {
					const base = o.name ?? o.kind ?? o.optionId ?? "?";
					const n = (seen.get(base) ?? 0) + 1;
					seen.set(base, n);
					return n === 1 ? base : `${base} (${n})`;
				});
				const title = req.toolCall?.title ? `agy requests: ${req.toolCall.title}` : "agy requests permission";
				const picked = await ui.select(title, labels, { signal });
				if (picked === undefined) return undefined;
				const idx = labels.indexOf(picked);
				return idx >= 0 ? (req.options[idx]?.optionId ?? undefined) : undefined;
			});
		},
		log: acpLog,
		mcpServers: () => {
			const handle = mcpHandle;
			if (!handle) return [];
			// The bridge 403s any request without the shared-secret header; the
			// stream engine carries it via mcp_config.json, ACP via headers[].
			return [
				{
					name: "pi-bridge",
					type: "http",
					url: `http://127.0.0.1:${handle.port}/mcp`,
					headers: [{ name: TOKEN_HEADER, value: handle.token }],
				},
			];
		},
	});
const activeDriver = (): TurnDriver => acpDriver;
		// The no-patch pi-tool round-trip store: the MCP bridge parks calls here;
	// the provider emits them as real pi toolUse turns and completes them from
	// the next call's toolResult.
	const roundTrips = new ToolRoundTrips(
		activeDriver,
		(s, d, level) =>
			fileLog.log(
				s,
				d,
				level ?? (s === "round-trip-fail" ? (isRoutinePark(d) ? "debug" : "warn") : "debug"),
			),
		// Delegation tools hold the sync window 120s (issue #6); config adds
		// extra long-running names, re-read per call so edits apply live.
		{ escalateAfterMs: (name) => defaultEscalateAfterMs(name, loadConfig().escalateLongTools) },
	);
// Subagent roster: folded from every driver activity via
	// the provider; /agy subagents renders it. In-memory, process-lifetime.
	const roster = new SubagentRoster();
	// ACP tool activity is display-only: durable Pi entries with native-looking
	// titles and optional diffs. Unlike a synthetic Pi toolCall this does not
	// re-execute edits, park the turn, or add tool results to model context.
		{
			pi.registerEntryRenderer<NativeDisplayEvent>("agy-native-event", (entry, { expanded }, theme) => {
			const event = entry.data;
			// Collapsed detail: most-specific signal wins (path, command, agy's own
			// display text). The name is NOT a fallback here - it rendered "ls ls"
			// duplication whenever the event carried neither path nor command.
			const firstLine = (value: string | undefined): string | undefined => value?.split(/\r?\n/, 1)[0].trim() || undefined;
			const detail = event?.path ? path.basename(event.path) : firstLine(event?.query) ?? firstLine(event?.command) ?? firstLine(event?.output);
			const status = event?.status === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const lines = [`${status} ${theme.fg("toolTitle", event?.name ?? "Antigravity")}${detail ? ` ${theme.fg("muted", detail.slice(0, 160))}` : ""}`];
			if (expanded) {
				if (event?.path) lines.push(theme.fg("dim", event.path));
				if (event?.diff) {
					for (const line of event.diff.split("\n")) {
						const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext";
						lines.push(theme.fg(color, line));
					}
				}
				if (event?.output && (!event.diff || event.status === "failed")) lines.push(theme.fg("toolOutput", event.output));
			}
			return new Text(lines.join("\n"), 0, 0);
		});
		// Collapsed poll runs: one ♊︎-marked counted line per consecutive poll
		// burst instead of one entry per poll.
		pi.registerEntryRenderer<PollRunData>("agy-poll-run", (entry, { expanded }, theme) => {
			const run = entry.data;
			const count = run?.count ?? 0;
			const label = `Poll ${run?.target ?? "bridge call"} (x${count}${run?.state === "failed" ? ", failed" : ""})`;
			const lines = [`♊︎ ${theme.fg("toolTitle", POLL_TOOL_NAME)} ${theme.fg("muted", label)}`];
			if (expanded && run) {
				const time = (iso: string): string => new Date(iso).toLocaleTimeString();
				lines.push(theme.fg("dim", `${count} ${count === 1 ? "poll" : "polls"}, ${time(run.firstAt)} → ${time(run.lastAt)}`));
			}
			return new Text(lines.join("\n"), 0, 0);
		});
	}
	let pendingNativeTools = 0;
	const pollRuns = new PollRunFolder();
	const closePollRun = (): void => {
		const settled = pollRuns.flush();
		if (settled) pi.appendEntry<PollRunData>("agy-poll-run", settled);
		setDimStatus("agy-poll", undefined);
	};
	// Footer statuses render muted, matching pi-hostname's dim treatment.
	const setDimStatus = (key: string, text: string | undefined): void => {
		const ui = activeUi;
		if (!ui) return;
		ui.setStatus(key, text === undefined ? undefined : ui.theme.fg("dim", text));
	};
	const onNativeEvent = (event: NativeDisplayEvent): void => {
// Polls are bridge-local (never get a genuine Pi card); the mcpServer
		// tag is unreliable on these frames, so the tool name discriminates.
		if (event.name === POLL_TOOL_NAME) {
			const view = event.callId ? roundTrips.poll(event.callId) : undefined;
			const switched = pollRuns.add(view?.name ?? "unknown call", view?.state ?? "running", new Date());
			if (switched) pi.appendEntry<PollRunData>("agy-poll-run", switched);
			const open = pollRuns.open;
			setDimStatus("agy-poll", open ? `♊︎ bridge_poll_result → ${open.target} (x${open.count})` : undefined);
			return;
		}
		closePollRun();
		if (/^pi-bridge(?:-\d+)?$/.test(event.mcpServer ?? "")) return;
		// MCP calls through our own pi-bridge already have genuine Pi tool cards;
		// only native Antigravity / other MCP events need display-only entries.
		if (event.status === "started") {
			pendingNativeTools++;
			setDimStatus("agy-native", `agy ${event.name}… (${pendingNativeTools})`);
			return;
		}
		pendingNativeTools = Math.max(0, pendingNativeTools - 1);
		if (pendingNativeTools === 0) activeUi?.setStatus("agy-native", undefined);
		// Bound persisted session size; the ACP result and diff may be megabytes.
		// path stays whole: the compaction fileOps (#32) fold it verbatim.
		pi.appendEntry<NativeDisplayEvent>("agy-native-event", {
			...event,
			output: event.output?.slice(0, 4000),
			diff: event.diff?.slice(0, 12000),
			command: event.command?.slice(0, 500),
			query: event.query?.slice(0, 500),
		});
	};
	// A settled turn cannot answer its parked calls; the driver never sees
	// ToolRoundTrips, so the provider bridges the two here (both engines).
	// The file log records the outcome first: ERROR/aborted turns are the
	// single most useful support signal.
	let replayLife: ReplayLifecycle | undefined; // set once replay registers, below
	const onTurnEnd = (outcome: TurnOutcome) => {
		fileLog.log(
			"turn-end",
			// Error text can embed the child's stderr tail; cap it in line with
			// the ACP driver's 200-char stderr slices.
			{ status: outcome.status, error: outcome.error?.slice(0, 500), aborted: outcome.aborted },
			outcome.status === "OK" ? "info" : "warn",
		);
		// A settled turn can still be continued after a replay park (Pi calls back
		// once its hooks are done), unless it ended aborted: then nothing will.
		if (replayLife) replayLife.turnEnded(outcome, FAIL_REASON_TURN_END);
		else roundTrips.failAll(FAIL_REASON_TURN_END);
		// Closes a poll run that no display event flushed.
		closePollRun();
		// Stamp live escalations with the ended turn's conversation: the park
		// pass returns before the provider's store.set, so a first-turn park
		// has no other record of where its result must be re-delivered.
		if (outcome.conversationId) {
			lastConversationId = outcome.conversationId;
			roundTrips.stampConversation(outcome.conversationId);
		}
	};
acpDriver.onTurnEnd = onTurnEnd;
	// Pi's normal footer receives the incremental usage above. Mark the
	// numbers as estimates in the status area too; ACP currently drops the
	// SDK's exact usage metadata before it reaches the client.
		{
			let lastUsageStatus = "";
		// Per-session usage accumulator. Replace-per-message, never sum-per-event:
		// message_update refires with growing totals while an assistant message
		// streams, so adding on every event would double-count.
		const usageByMessage = new Map<number, { input: number; output: number; cacheRead: number }>();
		let usageTurnStart = { calls: 0, input: 0, output: 0, cacheRead: 0 };
		const usageSums = () => {
			let input = 0;
			let output = 0;
			let cacheRead = 0;
			for (const u of usageByMessage.values()) {
				input += u.input;
				output += u.output;
				cacheRead += u.cacheRead;
			}
			return { input, output, cacheRead, calls: usageByMessage.size };
		};
		// Read once per agent run: config is re-read from disk on every loadConfig(),
		// and message_update fires per streamed delta.
		let usageEstimateOn = true;
		pi.on("agent_start", () => {
			usageTurnStart = usageSums();
			usageEstimateOn = loadConfig().acp.usageEstimate !== "off";
		});
		pi.on("message_update", (event, ctx) => {
			if (!ctx.hasUI || event.message.role !== "assistant" || event.message.provider !== "agy" || !usageEstimateOn) return;
			const { input, output, cacheRead } = event.message.usage;
			// AssistantMessage carries no id; the request-start timestamp is the
			// per-inference key and is stable across streaming updates.
			usageByMessage.set(event.message.timestamp, { input, output, cacheRead });
			// Per-turn token chatter in the footer is debug detail (N12); the same
			// numbers go to the file log at turn end. Checked before any formatting.
			if (!["1", "true", "on"].includes((process.env.AGY_DEBUG ?? "").toLowerCase())) return;
			const sums = usageSums();
			const cacheBase = sums.input + sums.cacheRead;
			const cachePct = cacheBase > 0 ? Math.round((sums.cacheRead / cacheBase) * 100) : 0;
			const status = ctx.ui.theme.fg("dim", `ACP ≈ ${input} in / ${output} out · cache ${cachePct}% · ${sums.calls} calls`);
			if (status !== lastUsageStatus) {
				lastUsageStatus = status;
				ctx.ui.setStatus("agy-usage", status);
			}
		});
		const clearUsageStatus = (_event: unknown, ctx: { hasUI: boolean; ui: ExtensionUIContext }) => {
			const sums = usageSums();
			const turn = {
				calls: sums.calls - usageTurnStart.calls,
				input: sums.input - usageTurnStart.input,
				output: sums.output - usageTurnStart.output,
				cacheRead: sums.cacheRead - usageTurnStart.cacheRead,
			};
			if (turn.calls > 0) {
				const base = turn.input + turn.cacheRead;
				fileLog.log("turn-usage", { ...turn, cachePct: base > 0 ? Math.round((turn.cacheRead / base) * 100) : 0 });
			}
			lastUsageStatus = "";
			if (ctx.hasUI) ctx.ui.setStatus("agy-usage", undefined);
		};
		pi.on("agent_end", (event, ctx) => {
			clearUsageStatus(event, ctx);
			usageByMessage.clear();
			pendingNativeTools = 0;
			closePollRun();
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
		pi.on("session_shutdown", (event, ctx) => {
			clearUsageStatus(event, ctx);
			pendingNativeTools = 0;
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
	}
	// agy-native background-task watcher (src/background-watch.ts). The
	// provider flags turns that used the WaitMsBeforeAsync shape; at the
	// settled turn end this arms a filesystem watcher over the conversation's
	// task logs and wakes the model when they go quiet. One watcher per
	// conversation; armed/settled pi entries survive /resume so a reload
	// mid-watch re-arms instead of losing the completion notice.
	const backgroundWatchers = new Map<string, BackgroundWatchHandle>();
	let backgroundWatchDisposed = false;
	const sendTaskWake = (content: string): void => {
		if (backgroundWatchDisposed) return;
		try {
			// Custom message at user-role authority: redact secrets, banner and
			// liveness-only wording come from buildTaskWakeContent.
			pi.sendMessage({ customType: "agy-background-task", content: redactText(content), display: true }, { triggerTurn: true, deliverAs: "followUp" });
		} catch {
			// Stale runtime after shutdown won the race; the notice is lost, stay quiet.
		}
	};
	const armConversationWatcher = (conversationId: string, turnStartMs: number, opts?: { armedAt?: number; recordArmed?: boolean }): void => {
		const conversationDir = agyConversationDir(conversationId);
		backgroundWatchers.get(conversationId)?.stop();
		const armedAt = opts?.armedAt ?? Date.now();
		if (opts?.recordArmed !== false) {
			try {
				pi.appendEntry<BackgroundWatchEntry>("agy-background-watch", { kind: "armed", conversationId, turnStartMs, armedAt });
			} catch { /* persistence is best-effort; the in-memory watch still works */ }
		}
		const handle = armBackgroundWatch({
			conversationId,
			conversationDir,
			turnStartMs,
			listTasks: listAgyTasks,
			tail: tailAgyTaskLog,
			onSettle: (result) => {
				try {
					pi.appendEntry<BackgroundWatchEntry>("agy-background-watch", { kind: "settled", conversationId, armedAt, settledAt: Date.now(), taskIds: result.taskIds });
				} catch { /* best-effort */ }
			},
			sendWake: sendTaskWake,
			log: fileLog.log.bind(fileLog),
		});
		backgroundWatchers.set(conversationId, handle);
	};
	// Reload resume: pi wipes extension module state on /new, /resume, /fork
	// and /reload while the agy-side task keeps running. Armed records without
	// a settled twin re-arm; the settled record prevents any double wake.
	pi.on("session_start", (event, ctx) => {
		try {
			const records: Array<{ customType: string; data: unknown }> = [];
			for (const e of ctx.sessionManager.getEntries()) {
				if ("customType" in e && e.customType === "agy-background-watch") {
					records.push({ customType: e.customType, data: (e as { data?: unknown }).data });
				}
			}
			for (const plan of rearmPlansFromEntries(records)) {
				if (!backgroundWatchers.has(plan.conversationId)) {
					armConversationWatcher(plan.conversationId, plan.turnStartMs, { armedAt: plan.armedAt, recordArmed: false });
					fileLog.log("background-watch-rearm", { conversation: plan.conversationId, armedAt: plan.armedAt }, "info");
				}
			}
		} catch (err) {
			fileLog.log("background-watch-sweep-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	// Bindings must reach disk before the host exits (headless/print modes
	// exit right after session_shutdown).
	pi.on("session_shutdown", () => store.flush());
	// Session keys whose bound agy conversation was rotated on session_compact
	// so the next turn starts a fresh backend conversation and ships the
	// compaction summary once (even when config.digest is disabled).
	const pendingCompactionHandoff = new Set<string>();
	pi.on("session_shutdown", () => {
		backgroundWatchDisposed = true;
		for (const handle of backgroundWatchers.values()) handle.stop();
		backgroundWatchers.clear();
		pendingCompactionHandoff.clear();
	});
	pi.on("session_before_compact", async (event) => {
		try {
			// Native ACP activity lives only in display entries the summarizer
			// never sees; fileOps is what carries it into the summary (#32).
			// Older peer builds may omit branchEntries despite the type (#32).
			collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
		} catch (err) {
			fileLog.log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		try {
			// A parked turn can only be unparked by the continuation the
			// summarizer itself blocks, so close it before the summary runs (#33).
			const preempted = await preemptParkedTurnForCompaction(activeDriver(), roundTrips, {
				log: (msg, data, level) => fileLog.log(msg, data, level ?? "info"),
			});
			// Compaction closed the turn: nothing is left to continue.
			if (preempted) replayLife?.dropState();
			if (preempted && activeUi) {
				activeUi.notify(
					"Compaction interrupted a parked agy turn; its tool results will be re-sent to the next agy conversation.",
					"warning",
				);
			}
		} catch (err) {
			fileLog.log(
				"compaction-preempt-error",
				{ error: err instanceof Error ? err.message : String(err) },
				"warn",
			);
		}
	});
	pi.on("session_compact", (_event, ctx) => {
		try {
			// Shape-cast as in model_select below: tolerate pi builds whose dts
			// omits getSessionId.
			const sm = ctx.sessionManager as { getSessionId?: () => string };
			const sid = sm.getSessionId?.();
			const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd);
			const rotated = rotateSessionOnCompaction(store, key, pendingCompactionHandoff);
			if (rotated) {
				fileLog.log("session-compact-rotate", { key, previousConversation: rotated }, "info");
			}
		} catch (err) {
			fileLog.log("session-compact-rotate-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	// Deferred session runtime activation: sessions that stay on non-agy models
	// skip bridge startup, skill scanning, and `agy --version` checks until the
	// first agy model select, agy turn, or `/agy` command.
	type AgySessionContext = {
		hasUI: boolean;
		ui: ExtensionUIContext;
		mode?: string;
		isProjectTrusted: () => boolean;
	};
	let lastSessionCtx: AgySessionContext | null = null;
	let agyRuntimeReady = false;
	let agyRuntimePromise: Promise<void> | null = null;
	let ensureAgyRuntime: (ctx?: AgySessionContext) => Promise<void> = async () => {};

	// Model-switch handoff toast: entering an unbound antigravity model
	// mid-session opens a fresh agy conversation on the next turn; the
	// digest re-delivers pi-side context into it. UI only.
	pi.on("model_select", (event, ctx) => {
		if (event.model?.provider === "agy" || event.model?.api === "agy-bridge") {
			ensureAgyRuntime(ctx as unknown as AgySessionContext).catch((err) => {
				// A throw while activating (e.g. staging the gate) must not become an
				// unhandled rejection; the turn path retries and surfaces it.
				fileLog.log("runtime-activation-failed", { error: err instanceof Error ? err.message : String(err) }, "error");
			});
		}
		try {
			const msg = handoffToast({
				api: event.model?.api,
				digestEnabled: loadConfig().digest,
				source: event.source,
				bound: (() => {
					// Shape-cast as in the session_compact handler above: tolerate pi
					// builds whose dts omits getSessionId.
					const sm = ctx.sessionManager as { getSessionId?: () => string };
					const sid = sm.getSessionId?.();
					const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd);
					return store.get(key) !== null;
				})(),
				hasContext: ctx.sessionManager
					.getEntries()
					.some((e) => (e as { type?: string }).type === "message"),
			});
			if (msg && ctx.hasUI) ctx.ui.notify(msg, "info");
		} catch (err) {
			fileLog.log("handoff-toast-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	// Native tool replay: real Pi cards for agy's own tool calls (src/replay).
	const replay = registerAgyReplay(pi);
	// Drops parked replay state when nothing can continue it (src/replay/lifecycle.ts).
	replayLife = installReplayLifecycle(pi, replay, roundTrips);
	const rawStreamSimple = createStreamSimple({
		entries,
		store,
			driver: acpDriver,
			roundTrips,
			replay,
			onNativeEvent,
		onNativeBackground: (info) => armConversationWatcher(info.conversationId, info.turnStartMs),
		roster,
		gateUnavailable: () => gateUnavailable,
		pendingCompactionHandoff,
			isRegisteredTool: (name) => pi.getAllTools().some((tool) => tool.name === name),
			hasActiveTool: (name) => !hiddenBridgeTools.has(name) && pi.getActiveTools().includes(name),
log: fileLog.log.bind(fileLog),
	});
	const streamSimple: typeof rawStreamSimple = (model, context, options) => {
		if (agyRuntimeReady || !lastSessionCtx) {
			return rawStreamSimple(model, context, options);
		}
		const proxy = createAssistantMessageEventStream();
		void ensureAgyRuntime(lastSessionCtx)
			.then(async () => {
				for await (const ev of rawStreamSimple(model, context, options)) {
					proxy.push(ev);
				}
				proxy.end();
			})
			.catch((err) => {
				proxy.push({
					type: "error",
					reason: "error",
					error: {
						role: "assistant",
						content: [{ type: "text", text: "" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "error",
						errorMessage: err instanceof Error ? err.message : String(err),
						timestamp: Date.now(),
					},
				});
				proxy.end();
			});
		return proxy;
	};

	const joinRealm = () =>
		realm.join({
			sessionId: () => liveSessionId(currentSessionManager),
			streamSimple,
hasActiveTurn: () => acpDriver.activeHandle !== null,
			conversationId: () =>
				acpDriver.snapshot().conversationId ?? lastConversationId,
		});

pi.registerProvider("agy", {
		name: "Antigravity (agy)",
		baseUrl: "agy-bridge://agy",
		apiKey: "not-used",
		api: "agy-bridge",
		models: modelCatalog.toProviderModels(),
		refreshModels: (context) => modelCatalog.refreshModels(context),
		// pi-ai's provider registry is process-global and every session's factory
		// call registers again: register the realm's stable dispatcher so each
		// call routes to its own session's streamSimple.
		streamSimple: realm.streamSimple,
	});

	registerAgyCommand(pi, {
		entries,
		store,
		modelCatalog,
		acpDriver,
		getMcpPort: () => mcpHandle?.port ?? null,
		bridgeTools: getBridgeTools,
		hiddenBridgeTools,
		fileLog,
		roster,
		pendingCompactionHandoff,
		checkAgySetup,
		ensureAgyRuntime: (c) => ensureAgyRuntime(c),
		setActiveUi: (ui) => {
			activeUi = ui;
		},
	});

	function offerSetup(ui: ExtensionUIContext, explicit = false): void {
		if (agySetupOffer && explicit) {
			ui.notify(`CLI setup was already offered in this session. ${agyMissingMessage()}`, "info");
		}
		agySetupOffer ??= createAgySetupOffer({
			ui,
			binaryOverride: process.env.AGY_BIN || undefined,
			missingMessage: agyMissingMessage,
			log: (event, data, level) => fileLog.log(event, data, level),
		});
		void agySetupOffer();
	}

	// Availability checks never block bridge startup. The setup offer owns
	// prompting, deduplication, and failure containment.
async function checkAgySetup(ctx: { ui: ExtensionUIContext; mode: string }, explicit = false): Promise<void> {
		try {
			if (!isAgyInstalled(binary)) {
				if (ctx.mode === "tui") {
					offerSetup(ctx.ui, explicit);
				} else if (!agyMissingWarned) {
					agyMissingWarned = true;
					console.error(`[pi-agy-acp] ${agyMissingMessage()}`);
				}
				return;
			}
			if (agyVersionWarned) {
				// The installer no-ops on an existing install, so re-offering it
				// on an explicit re-check would toast a false "installed" (issue #19).
				if (explicit && ctx.mode === "tui") ctx.ui.notify(agyVersionMessage, "warning");
				return;
			}
			const rawCheck = await checkAgyCliVersion(binary);
const floor = MIN_AGY_ACP_VERSION;
			const check = agyVersionVerdict(rawCheck.raw, floor);
			if (check.status !== "unsupported") return;
			agyVersionWarned = true;
			agyVersionMessage = agyUpdateMessage(check.version ?? rawCheck.raw, floor);
			if (ctx.mode === "tui") {
				ctx.ui.notify(agyVersionMessage, "warning");
			} else console.error(`[pi-agy-acp] ${agyVersionMessage}`);
		} catch (err) {
			fileLog.log("agy-version-check", { error: String(err) }, "warn");
		}
	}

	// MCP tool bridge: expose pi's tools to agy over localhost Streamable HTTP.
	// Calls park in the provider's round-trip store and complete through pi's
	// normal toolUse loop (native cards, permissions, hooks) - no patch, no
	// privileged API. Started on session_start, torn down on session_shutdown.
	pi.on("session_start", async (event, ctx) => {
		currentSessionManager = ctx.sessionManager;
		lastSessionCtx = ctx as unknown as AgySessionContext;
		agyRuntimeReady = false;
		agyRuntimePromise = null;
		realmSession ??= joinRealm();
		if (ctx.hasUI) activeUi = ctx.ui;
		modelCatalog.flushPendingAuthError((msg) => {
			if (ctx.hasUI) {
				ctx.ui.notify(msg, "error");
				return true;
			}
			console.error(`[pi-agy-acp] ${msg}`);
			return true;
		});
// A hand editor never runs /agy: surface parse fallbacks where they
		// happen (issue #23). Headless sessions keep the stderr record.
		const configWarnings = loadConfig().parseWarnings;
		if (configWarnings?.length) {
			const msg = configWarningsMessage(configWarnings);
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			else console.error(`[pi-agy-acp] ${msg}`);
		}
		const activateAgyRuntime = async (runCtx: AgySessionContext): Promise<void> => {
		void checkAgySetup({ ui: runCtx.ui, mode: runCtx.mode ?? "tui" });
		// Bridge failure logger. Routine lifecycle (listening,
		// bridge-config-written/removed, closed) is normal startup/teardown
		// traffic: toasting it every session, or pinning it via stderr in
		// headless mode, was noise. Only genuine failures surface - as a
		// warning toast (ctx.ui.notify, ephemeral) or stderr when headless.
		// Per-turn success events (list-tools / call-tool) stay silent.
		const mcpLog = (s: string, d?: unknown) => {
			const failures = new Set([
				"http-error", "bridge-config-write-failed", "call-tool-fail",
				"transport-error", "handleRequest-error", "request-error",
				"request-handler-error", "unauthorized",
			]);
			// Daily file log gets every bridge event (call-tool/list-tools
			// traffic included - it is how a parked round-trip is traced); the
			// filters below only decide what reaches the user. Bridge calls
			// start/end at info (one record per tool call, the fragile-path
			// skeleton); list-tools and startup chatter stay verbose.
			// Routine abort traffic (failAll on turn end / session shutdown
			// answers every parked call with an error) is not a fault: debug
			// only. Any other call-tool-fail is a real rejection (e.g. "no
			// active antigravity turn" from a client that should not see the
			// bridge) and lands at error tier - default mode records errors
			// only, so this is the sole durable trace of the incident.
			const detail = (d as { msg?: string } | undefined)?.msg ?? "";
			const routineAbort =
				s === "call-tool-fail" &&
				isRoutineParkReason(detail);
			const level = !failures.has(s)
				? s === "call-tool" || s === "call-tool-ok"
					? "info"
					: "debug"
				: routineAbort
					? "debug"
					: s === "call-tool-fail"
						? "error"
						: "warn";
			fileLog.log(s, d, level);
			if (routineAbort) return;
			if (!failures.has(s)) return;
			const msg = `[pi-agy-acp mcp] ${s}${d !== undefined ? " " + JSON.stringify(d) : ""}`;
			if (runCtx.hasUI) runCtx.ui.notify(msg, "warning");
			else console.error(msg);
		};
		// Sweep crashed sessions even when the bridge is disabled.
sweepStaleBridgeDirs();
		sweepStagedAgyHomes();
		// A pi that was SIGKILLed leaves its agy to exit on stdin EOF; kill any
		// server that did not (owner dead, command line still ours).
		try {
			const swept = sweepOrphanAcpProcesses();
			if (swept.killed.length > 0) fileLog.log("orphan-acp-swept", { pids: swept.killed }, "warn");
		} catch (err) {
			fileLog.log("orphan-acp-sweep-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		// Start the bridge unless the user turned it off. No patch gate, no
		// consent flow: calls route through pi's normal toolUse loop. The
		// approval gate rides the same listener, so an active gate keeps it
		// running even with bridgeTools "none" (no pi tools are listed):
		// hiding pi tools from agy must never un-gate agy's native tools.
		const bridgeMode: BridgeTools = loadConfig().bridgeTools;
		// One resolution per session_start: the staging block below must gate
		// on the SAME verdict, or a mid-start flip leaves the gate unstaged
		// while gateUnavailable says pending (every turn refused until restart).
		const gateMode = resolveGateMode(loadConfig().approvals.gateMode, detectPermissionGateExtensions());
		if (mcpHandle) return; // already running (reload re-fires session_start)
		gateUnavailable = gateMode === "off" ? undefined : "approval gate not staged yet";
		if (bridgeMode === "none" && gateMode === "off") {
			// User opted out of both. A previous session in this process may have
			// had the gate on: drop its flag and its staged hooks so the next
			// agy acp does not install a hook that no listener answers (M4).
			gateActive = false;
			const unstaged = removeGateHooks();
			if (unstaged.wrote) fileLog.log("approval-unstaged", unstaged, "info");
			return;
		}
		// pi loads project skill locations only after the project is trusted;
		// mirror that gate. Global skill dirs are always scanned (kept as a
		// fallback handler if a resumed conversation invokes activate_skill;
		// blank-slate agy acp receives Pi's <skills> directly so we do not
		// duplicate the catalog in MCP tools/list).
		const skills: SkillLite[] = scanSkills(
			typeof runCtx.isProjectTrusted === "function" && runCtx.isProjectTrusted() ? { projectDir: process.cwd() } : {},
		);
		const listTools = () => {
			// /mcp and pi.setActiveTools() update the same live catalog. ACP gets
			// this endpoint through session/new or session/load; no global config write.
			const mode = loadConfig().bridgeTools;
			const authorized = getBridgeTools();
			const codemode = mode === "codemode" ? codemodeCatalog(authorized) : null;
			const { direct, proxied } = partitionBridgeTools(authorized);
			const directDefs = codemode
				? codemode.direct
				: direct.map((t) => ({
						name: t.name,
						description: t.description ?? t.name,
						inputSchema: serializeToolSchema(t.parameters),
					}));
			const tools = directDefs;
			const proxiedForInfo = codemode ? codemode.proxied : proxied;
			if (mode !== "none" && proxiedForInfo.length > 0) {
				tools.push(bridgeToolInfoDef(proxiedForInfo), bridgeCallToolDef());
			}
			// Bridge-local, like activate_skill: answered from the escalation
			// registry without a pi round-trip. Pairs with the STILL RUNNING
			// early-ack that keeps slow calls under agy's ~180s request deadline.
			tools.push({
				name: POLL_TOOL_NAME,
				description:
					"Fetch the result of a long-running bridge tool call that answered STILL RUNNING with a callId. The poll blocks up to 110 seconds for the result; call it again immediately if it still reports running.",
				inputSchema: {
					type: "object",
					properties: { callId: { type: "string", description: "callId from the STILL RUNNING answer" } },
					required: ["callId"],
				},
			});
			return tools;
		};
		// activate_skill never round-trips through pi: the bridge answers it
		// directly by reading the SKILL.md (pi has no skill tool to execute).
		const bridgeOnToolCall = (
			callId: string,
			name: string,
			args: Record<string, unknown>,
			signal: AbortSignal,
		) => {
			// Bridge-local, like activate_skill: answered from the escalation
			// registry, never parked into pi.
			if (name === POLL_TOOL_NAME) {
				const wanted = typeof args.callId === "string" ? args.callId : "";
				mcpLog("poll-tool", { callId: wanted });
				return answerPoll(roundTrips, wanted, signal, mcpLog);
			}
			if (name === TOOL_INFO_TOOL_NAME) {
				const mode = loadConfig().bridgeTools;
				const authorized = getBridgeTools();
				const cm = mode === "codemode" ? codemodeCatalog(authorized) : null;
				const { direct, proxied } = partitionBridgeTools(authorized);
				const proxiedForInfo = cm ? cm.proxied : proxied;
				const directForInfo = cm ? cm.direct : direct;
				return Promise.resolve(formatBridgeToolInfo(proxiedForInfo, args, { directTools: directForInfo }));
			}
			const dispatchPiTool = (targetName: string, targetArgs: Record<string, unknown>) =>
				roundTrips.onToolCall(callId, targetName, targetArgs, signal).then((r) => {
					// Early-ack: answer the HTTP request before agy's ~180s client
					// deadline with a poll handle; pi keeps executing meanwhile.
					if (!("escalated" in r)) return r;
					mcpLog("call-tool-escalated", { name: targetName, callId: r.callId });
					return formatEscalatedAck(r);
				});
			if (name === CALL_TOOL_NAME) {
				const parsed = parseBridgeCallRequest(args, getBridgeTools());
				if (!parsed.ok) {
					return Promise.resolve({ content: [{ type: "text", text: parsed.error }], isError: true });
				}
				return dispatchPiTool(parsed.name, parsed.args);
			}
			if (name !== ACTIVATE_SKILL_TOOL_NAME) {
				// Direct calls by tool name stay authorized so cached schemas from
				// earlier sessions still work, while disabled/hidden tools stay blocked.
				if (!getBridgeTools().some((tool) => tool.name === name)) {
					return Promise.resolve({ content: [{ type: "text", text: `Pi tool ${name} is not active or not exposed to Antigravity` }], isError: true });
				}
				return dispatchPiTool(name, args);
			}
			const wanted = typeof args.name === "string" ? args.name : "";
			const skill = loadConfig().bridgeTools !== "none" ? findSkillByName(skills, wanted) : undefined;
			const body = skill ? readSkillBody(skill) : `unknown skill: ${wanted || "(none given)"}`;
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: skill ? `${body}\n\n[skill resources dir: ${skill.dir}]` : `Error: ${body}`,
					},
				],
				isError: !skill,
			});
		};
		const activeRealm = realmSession ?? (realmSession = joinRealm());
		const r = await activeRealm.attachBridge(
			{
				listTools,
				onToolCall: bridgeOnToolCall,
				onApproval: (ticket, payload) => roundTrips.onApproval(ticket, payload),
			},
			mcpLog,
		);
		if (r.ok && r.handle) {
			mcpHandle = r.handle;
			// --- Approval gate (docs/TODO.md 2.5) ------------------------------
			// agy native tool calls pass through a pi-side approval: a PreToolUse
			// hook parks in the bridge, the provider emits a shadow toolUse, and
			// pi's permission extensions gate it like any native call. Off until
			// enabled (auto = on only when a third-party gate extension exists).
			{
				const cfg = loadConfig();
				const mode = gateMode;
				gateActive = mode !== "off";
if (mode !== "off") {
					// Staged-home hook delivery is probe-verified on agy 1.5.12
					// only (issue #18); older ACP builds may not honor it. Warn
					// so a silently inert gate is at least visible in the log.
					const cli = await checkAgyCliVersion(resolveAgyBinary());
					if (cli.status === "ok" && agyVersionVerdict(cli.raw, "1.5.12").status === "unsupported") {
						fileLog.log("approval-gate-agy-version-unverified", { version: cli.raw }, "warn");
					}
				}
				if (mode === "dedicated") {
					// The explicit antigravity_approve variant is planned; until it
					// ships, dedicated stages the same shadow tools. Say so, so the
					// config value never lies silently.
					fileLog.log("approval-dedicated-as-shadow", {}, "warn");
				}
				// Legacy cleanup (issue #5): 1.6.x staged the gate into the shared
				// workspace hooks.json, where standalone IDE/CLI sessions load it.
				// Staging now lives in the session-private add-dir; sweep groups left
				// behind by dead sessions from the old scheme. Live sessions' and
				// foreign groups are never touched.
				if (r.first) {
					const sweptLegacy = sweepWorkspaceGateGroups(process.cwd());
					if (sweptLegacy > 0) fileLog.log("approval-workspace-swept", { swept: sweptLegacy }, "info");
				}
				if (mode === "off") {
					// Gate off: drop this session's private hooks file.
					const unstaged = removeGateHooks();
					if (unstaged.wrote) fileLog.log("approval-unstaged", unstaged, "info");
				} else {
					// Script: per-realm file; 0600 because the realm token is
					// embedded (peer review 2026-09-07). Re-stage idempotently so
					// a partial failure on an earlier session never leaves the
					// gate un-staged while gateActive is true.
					const scriptPath = approvalHookScriptPath();
					fs.mkdirSync(path.dirname(scriptPath), { recursive: true, mode: 0o700 });
					fs.writeFileSync(
						scriptPath,
						hookScriptSource({
							port: r.handle.port,
							token: r.handle.realmToken,
							deadlineMs: APPROVAL_PARK_MS,
						}),
						{ mode: 0o600 },
					);
					// Private per-realm staging (issue #5 isolation): the gate group goes
					// into the bridge add-dir that ONLY this process's agy receives.
					const staged = stageGateHooks(bridgeMcpConfigDir(), {
						port: r.handle.port,
						token: r.handle.realmToken,
						scriptPath,
						parkBudgetMs: APPROVAL_PARK_MS,
					});
					fileLog.log("approval-staged", { mode, script: scriptPath, ...staged }, staged.wrote ? "info" : "debug");

					// Shadow bases: factory twins of pi's own builtins (public API).
					// pi.getAllTools() is unusable here: it returns ToolInfo, which
					// strips execute. Marker calls never execute; non-marker calls
					// delegate to the twins, so behavior matches the standard
					// builtins. The shadow replaces bash for EVERY model, so the
					// twin gets the same shellCommandPrefix/shellPath settings pi
					// gives its own bash (session-level bash-operations overrides
					// are still not inherited; documented in README).
					const gateCwd = process.cwd();
					const bases: Record<string, AnyToolDefinition> = {
						bash: createBashToolDefinition(gateCwd, bashSettingsOptions(pi)) as unknown as AnyToolDefinition,
						write: createWriteToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						edit: createEditToolDefinition(gateCwd) as unknown as AnyToolDefinition,
					};
					const askMode = cfg.approvals.mode;
					const policy: GatePolicy = async ({ tool, params, ctx }) => {
						if (askMode === "allow") return { allow: true };
						if (askMode === "deny") {
							return { allow: false, reason: `blocked by approval gate (mode: deny): ${tool}` };
						}
						const extCtx = ctx as { hasUI?: boolean; ui?: Pick<ExtensionUIContext, "confirm"> } | undefined;
						if (!extCtx?.hasUI || typeof extCtx.ui?.confirm !== "function") {
							return { allow: false, reason: `approval gate: no UI to approve ${tool} (headless)` };
						}
						const what =
							typeof params.command === "string"
								? params.command
								: typeof params.path === "string"
									? params.path
									: JSON.stringify(stripMarkerFields(params)).slice(0, 200);
						// Dialog lock: parallel agy tool approvals queue up instead of
						// clobbering the live dialog (which silently loses the approval).
						// Capture the narrowed method: TS drops the guard's narrowing
						// inside the deferred closure.
						const uiConfirm = extCtx.ui.confirm.bind(extCtx.ui);
						const ok = await withDialogLock(() =>
							uiConfirm(`agy ${tool}?`, what, { timeout: APPROVAL_PARK_MS }),
						);
						return ok ? { allow: true } : { allow: false, reason: `declined in pi (agy ${tool})` };
					};
					const handle = r.handle;
					for (const [name, base] of Object.entries(bases)) {
						pi.registerTool(
							createShadowTool(base, policy, { verifyTicket: (t) => handle.approvals.has(t) }),
						);
					}
					// The park is wired ONLY after the shadows are registered AND
					// ours: pi keeps the first registration of a tool name, so an
					// extension loaded earlier (tool-presentation) can silently
					// own bash/write/edit. An approval toolUse would then run the
					// real builtin locally, so the gate stays unavailable.
					const foreign = gateShadowsNotOwned(pi.getAllTools());
					if (foreign.length > 0) {
						gateUnavailable = `another extension owns the pi ${foreign.join("/")} tool, so the gate's shadow tools are not active`;
						fileLog.log("gate-shadow-not-owned", { tools: foreign }, "error");
					} else {
						roundTrips.approvalPark = handle.approvals;
						gateUnavailable = undefined;
					}
				}
			}
		} else {
			if (gateUnavailable) gateUnavailable = `MCP listener failed: ${r.reason}`;
			console.error(`[pi-agy-acp] MCP tool bridge disabled: ${r.reason}`);
		}
		// Interactive sessions: boot `agy acp` + initial session in the background
		// as soon as an agy model is selected so Turn 1 skips the 2.5-3.5s cold boot.
		if (runCtx.hasUI && isAgyInstalled(binary)) {
			void acpDriver.warm(process.cwd());
		}
		};
		ensureAgyRuntime = (triggerCtx) => {
			if (agyRuntimeReady) return Promise.resolve();
			if (agyRuntimePromise) return agyRuntimePromise;
			const target = triggerCtx ?? lastSessionCtx;
			if (!target) return Promise.resolve();
			agyRuntimePromise = activateAgyRuntime(target)
				.then(() => {
					agyRuntimeReady = true;
				})
				.catch((err) => {
					agyRuntimePromise = null;
					throw err;
				});
			return agyRuntimePromise;
		};
		const startModel = (ctx as { model?: { provider?: unknown } }).model;
		const isAgyOrTestProxy =
			startModel !== undefined &&
			(startModel.provider === "agy" || typeof startModel.provider !== "string");
		if (isAgyOrTestProxy) {
			await ensureAgyRuntime(ctx as unknown as AgySessionContext);
		}
	});
	pi.on("session_shutdown", async () => {
		// The UI is going away; a later auth-url must fall back to stderr
		// instead of toasting into a dead UI (where it would be lost).
		activeUi = null;
		agyRuntimeReady = false;
		agyRuntimePromise = null;
		lastSessionCtx = null;
		const h = mcpHandle;
		mcpHandle = null;
		try {
			// "recycle", NOT "shutdown": pi fires session_shutdown on /new, /resume
			// and /fork (docs/extensions.md session lifecycle), not only on process
			// exit. The drivers are process-lifetime singletons; closing them with
			// "shutdown" latched them permanently and every later turn failed with
			// "ACP driver is shut down." (regression 2026-09-07). Recycle kills the
			// connection now; the next turn respawns it. event.reason is
			// deliberately ignored: recycle is correct even on real process exit
			// ("quit") - the connection kill is identical and nothing runs after.
await acpDriver.close("recycle", "session shutdown");
			roundTrips.failAll(FAIL_REASON_SHUTDOWN);
			await h?.close();
			hiddenBridgeTools.clear();
		} finally {
			// Gate state belongs to the session. /new, /resume and /fork re-run
			// activation, which sets it again; a stale flag would keep a hook staged
			// for a listener that is gone (M4). After failAll, so pending approval
			// tickets are still answered with a deny.
			gateActive = false;
			gateUnavailable = undefined;
			roundTrips.approvalPark = undefined;
			// Leaving the realm revokes this session's route; only the last session
			// to leave tears down the shared listener and per-realm artifacts.
			await realmSession?.leave();
			realmSession = null;
			// Writes are queued fire-and-forget; a fast exit must not leave an empty file.
			await fileLog.flush();
		}
	});
}

// --- /agy command -----------------------------------------------------------

interface AgyCommandCtx {
	entries: AgyModelEntry[];
	store: SessionStore;
	modelCatalog: AgyModelCatalog;
	acpDriver: AcpDriver;
getMcpPort: () => number | null;
	bridgeTools: () => Array<{ name: string }>;
	hiddenBridgeTools: Set<string>;
	/** Daily file logger (src/daily-log.ts); command + doctor surfacing. */
	fileLog: DailyLogger;
	/** Live subagent roster (folded in the provider); /agy subagents. */
	roster: SubagentRoster;
	pendingCompactionHandoff: Set<string>;
checkAgySetup: (ctx: { ui: ExtensionUIContext; mode: string }, explicit?: boolean) => Promise<void>;
	ensureAgyRuntime: (ctx?: { hasUI: boolean; ui: ExtensionUIContext; mode?: string; isProjectTrusted: () => boolean }) => Promise<void>;
	setActiveUi: (ui: ExtensionUIContext) => void;
}

interface PendingConfig {
	mode?: AgyMode;
	readOnly?: boolean;
	skipPermissions?: boolean;
turnTimeoutMin?: number;
bridgeTools?: BridgeTools;
	digest?: boolean;
	systemPrompt?: boolean;
	acp?: Partial<AcpConfig>;
}

function settingsRows(ctx: AgyCommandCtx): string[] {
	const config = loadConfig();
	const perm = config.skipPermissions ? "auto-approved (DANGEROUS)" : "prompt in Pi, reject when headless";
	// padEnd keyed to the longest label ("AskAntigravity thinking:") so the
	// value column stays aligned as labels grow. Doctor-only state (engine,
	// models, sessions, config path) lives in /agy doctor, not here: one
	// surface per concern — this is the config surface, doctor is health.
	const row = (label: string, value: string) => `  ${label.padEnd(24)} ${value}`;
	return [
		row("mode:", config.mode),
		row(
			"readOnly:",
			config.readOnly ? "on (provider turns are refused)" : "off",
		),
		row("permissions:", perm),
row("bridge tools:", config.bridgeTools),
		row("digest:", config.digest ? "on" : "off"),
		row("system prompt:", config.systemPrompt ? "on" : "off"),
		// issue #23: unparseable hand-edited values must not fail silently.
		...(config.parseWarnings ?? []).map((w, i) => row(i === 0 ? "config warnings:" : "", w)),
	];
}

function statusText(ctx: AgyCommandCtx): string {
	const config = loadConfig();
	return [
		"Antigravity bridge",
"  transport:     agy acp",
		`  models:        ${ctx.modelCatalog.statusSummary()}`,
		...settingsRows(ctx),
		`  sessions:      ${ctx.store.size} bound`,
		`  config:        ${configPath()}`,
		"",
		"Subcommands: /agy refresh, /agy auth, /agy auth-manual, /agy mode plan|accept-edits, /agy readonly on|off, /agy permissions on|off, /agy subagents, /agy quota, /agy artifacts [open <n|name>], /agy tasks [tail <id>], /agy bridge all|mcp|codemode|none, /agy tools [hide|show <name>|reset], /agy digest on|off, /agy system-prompt on|off, /agy timeout <1-1440|off>, /agy clear, /agy doctor",
	].join("\n");
}


function registerAgyCommand(pi: ExtensionAPI, ctx: AgyCommandCtx): void {
	pi.registerCommand("agy", {
		description:
			"Antigravity provider: doctor (health + settings), settings picker, clear sessions. Usage: /agy [refresh|doctor|auth|auth-manual|mode plan|accept-edits|readonly on|off|permissions on|off|subagents|quota|artifacts [open <n|name>]|tasks [tail <id>]|bridge all|mcp|codemode|none|tools [hide|show <name>|reset]|digest on|off|system-prompt on|off|timeout <1-1440|off>|clear]",
		handler: async (args, cmdCtx: ExtensionCommandContext) => {
			const ui = cmdCtx.ui;
			if (ui) ctx.setActiveUi(ui);
			await ctx.ensureAgyRuntime(cmdCtx as unknown as { hasUI: boolean; ui: ExtensionUIContext; mode?: string; isProjectTrusted: () => boolean });
			const mode = cmdCtx.mode;
			const sub = (args ?? "").trim().split(/\s+/)[0]?.toLowerCase();
			const val = (args ?? "").trim().split(/\s+/)[1]?.toLowerCase();
			ctx.fileLog.log("agy-command", { args }, "info");

			// Direct subcommands work everywhere (headless + TUI).
			if (sub === "clear") {
				ctx.store.clear();
				ctx.pendingCompactionHandoff.clear();
				ui?.notify("Cleared all antigravity session bindings.", "info");
				return;
			}
			if (sub === "timeout") {
				// Free-type entry point for the turn cap (the TUI picker only offers
				// presets). Same sanity rules as loadConfig: 1..MAX valid, off/0
				// disables, anything else rejected with the valid range.
				const live = loadConfig();
				const cur = live.turnTimeoutMin;
				if (!val) {
					ui?.notify(
						`Turn time cap: ${cur === 0 ? "off (no cap)" : `${cur}m`}. Usage: /agy timeout <1-${MAX_TURN_CAP_MIN}|off>. Default: off on an interactive pi, 20m headless.`,
						"info",
					);
					return;
				}
				const parsed = val === "off" ? 0 : parseCapMinutes(val, Number.NaN);
				if (Number.isNaN(parsed)) {
					ui?.notify(`Invalid turn cap "${val}". Use 1-${MAX_TURN_CAP_MIN} minutes, or off/0 to disable.`, "error");
					return;
				}
				saveConfig({ turnTimeoutMin: parsed });
				ui?.notify(
					parsed === 0
						? `Turn time cap disabled. The inactivity stall guard (${live.inactivityTimeoutMin}m silence) still applies.`
						: `Turn time cap set to ${parsed}m. Takes effect next turn.`,
					"info",
				);
				return;
			}
			if (sub === "refresh") {
				const alreadyReportedAuth = ctx.modelCatalog.lastAuthError !== null;
				await cmdCtx.modelRegistry.refresh({ force: true, providers: ["agy"] });
				if (ctx.modelCatalog.lastAuthError) {
					if (alreadyReportedAuth) ui?.notify(ctx.modelCatalog.lastAuthError, "error");
				} else {
					ui?.notify(`Antigravity models refreshed: ${ctx.modelCatalog.statusSummary()}.`, "info");
				}
				return;
			}
			if (sub === "auth") {
				ui?.notify(agyAuthenticationMessage(), "info");
				return;
			}
			if (sub === "auth-manual") {
				ui?.notify(
					[
"agy acp uses the agy CLI and its cached Google credentials.",
						"",
						"Install on Linux or macOS:",
						"  curl -fsSL https://antigravity.google/cli/install.sh | bash",
						"Install on Windows PowerShell:",
						"  irm https://antigravity.google/cli/install.ps1 | iex",
						"",
						agyAuthenticationMessage(),
					].join("\n"),
					"info",
				);
				return;
			}
			if (sub === "doctor") {
				const config = loadConfig();
				const snap = ctx.acpDriver.snapshot();
				const port = ctx.getMcpPort();
				const rawCliCheck = await checkAgyCliVersion(resolveAgyBinary());
const cliFloor = MIN_AGY_ACP_VERSION;
				const cliCheck = rawCliCheck.status === "ok" || rawCliCheck.status === "unsupported"
					? agyVersionVerdict(rawCliCheck.raw, cliFloor)
					: rawCliCheck;
				const lines = [
					"Antigravity doctor (no tokens spent)",
`  bridge:        ${config.bridgeTools}${port ? ` (port ${port})` : " (not running)"}`,
					...(config.bridgeTools === "codemode" && !pi.getActiveTools().includes("codemode")
						? ["  bridge:        codemode tool INACTIVE in pi; agy sees an all-mode catalog without the codemode note. Activate with --tools codemode or the defaultTools setting."]
						: []),
					`  driver:        ${snap.state}${snap.pid ? ` pid=${snap.pid}` : ""}${snap.conversationId ? ` session=${snap.conversationId.slice(0, 8)}` : ""}`,
					`  driver stats:  spawns=${snap.stats.spawns} turns=${snap.stats.turns} reused=${snap.stats.reused} recycles=${snap.stats.recycles}${snap.stats.lastRecycleReason ? ` (last: ${snap.stats.lastRecycleReason})` : ""}`,
					`  sessions:      ${ctx.store.size} bound`,
					`  models:        ${ctx.modelCatalog.statusSummary()}`,
					`  agy cli:       ${describeAgyVersionCheck(cliCheck)} (min ${cliFloor})`,
					`  config:        ${configPath()}`,
					`  logs:          ${logsDir()} (attach recent days' files when reporting issues; set AGY_DEBUG=1 to capture details)`,
				];
if (snap.acp) {
					lines.push(
						`  acp session:   ${snap.acp.sessionId ?? "(none)"}`,
						`  acp server:    ${snap.acp.serverVersion ?? "unknown"}${snap.acp.agentTitle ? ` (${snap.acp.agentTitle})` : ""}`,
						`  acp stats:     prompts=${snap.acp.prompts} created=${snap.acp.sessionsCreated} loaded=${snap.acp.sessionsLoaded} kills=${snap.acp.kills} reconnects=${snap.acp.reconnects}`,
					);
					// Gate B watch: silent while the server offers no token counts; one
					// line the day it starts (then real usage mapping is worth wiring).
					if (snap.acp.usageSeen) {
						lines.push("  acp tokens:    NATIVE exact usage in PromptResponse");
					} else if (config.acp.usageEstimate !== "off") {
						lines.push(`  acp tokens:    ESTIMATED client-side (mode: ${config.acp.usageEstimate}; auto-off once the server sends real usage)`);
					}
				}
				if (snap.lifecycle.length > 0) {
					lines.push("  lifecycle (last 5):");
					for (const entry of snap.lifecycle.slice(-5)) lines.push(`    ${entry}`);
				}
lines.push("  acp transport: agy acp (shared CLI authentication, isolated MCP home)");
if (resolveGateMode(config.approvals.gateMode, detectPermissionGateExtensions()) !== "off"
				&& rawCliCheck.status === "ok" && agyVersionVerdict(rawCliCheck.raw, "1.5.12").status === "unsupported") {
				// Same condition as the session_start wiring warn, surfaced here
				// because a daily-log-only signal is easy to miss (review S2).
				lines.push(`  approval gate: ON but hook delivery is verified only on agy >= 1.5.12 (this: ${rawCliCheck.raw}; issue #18)`);
			}
				const retiredAuth = path.join(os.homedir(), ".gemini", "antigravity-acp");
				if (fs.existsSync(retiredAuth)) lines.push(`  retired auth:  ${retiredAuth} is unused; remove it manually when no longer needed`);
				// The config surface lives here too, so doctor is the ONE status
				// surface (former /agy status is gone).
				lines.push("", "settings:", ...settingsRows(ctx));
				ui?.notify(lines.join("\n"), "info");
				return;
			}
			if (sub === "mode") {
				if (val === "plan" || val === "accept-edits") {
if (val === "plan") {
						ui?.notify("plan cannot be enforced on provider turns: the CLI does not gate writes under plan (google-antigravity/antigravity-cli#1181), so provider plan turns are disabled. Staying on accept-edits.", "warning");
						return;
					}
					const next = saveConfig({ mode: val as AgyMode });
					// readOnly fail-closes provider turns regardless of this knob;
					// never let the confirmation imply turns will run. loadConfig, not
					// next: saveConfig merges the raw file, so an env-only readOnly
					// would otherwise read as off here.
					const effectiveReadonly = loadConfig().readOnly;
					if (effectiveReadonly) {
						ui?.notify(`mode set to ${next.mode}, but readOnly is on: provider turns are refused. /agy readonly off to lift.`, "info");
					} else {
						ui?.notify(`mode set to ${next.mode}`, "info");
					}
				} else {
					const cfg = loadConfig();
					ui?.notify(
						`current mode: ${cfg.mode}${cfg.readOnly ? " (readOnly on: provider turns are refused)" : ""}\nusage: /agy mode plan|accept-edits`,
						"info",
					);
				}
				return;
			}
			if (sub === "readonly") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ readOnly: val === "on" });
					ui?.notify(
						next.readOnly
							? "readOnly is on: provider turns are REFUSED (the agy CLI has no review-only enforcement on any path; probed 2026-10-07). Enforce read-only in the host, then /agy readonly off."
							: "readOnly off: provider turns follow /agy mode again.",
						"info",
					);
					// Compare effective vs saved: the env can force either direction
					// (AGY_READONLY=1 keeps refusals on after /agy readonly off;
					// AGY_READONLY=0 silently keeps readOnly off after /agy readonly on).
					if (loadConfig().readOnly !== next.readOnly) {
						ui?.notify(`AGY_READONLY is set in this environment and overrides the config: readOnly stays ${loadConfig().readOnly ? "on (refusing)" : "off"} until you unset it.`, "warning");
					}
				} else {
					const cfg = loadConfig();
					ui?.notify(
						`readOnly is ${cfg.readOnly ? "on (provider turns are refused)" : "off"}\nusage: /agy readonly on|off. Fail-closed: the CLI has no review-only enforcement on any path (probed 2026-10-07), so on = refuse.`,
						"info",
					);
				}
				return;
			}
			if (sub === "tasks") {
				const snap = ctx.acpDriver.snapshot();
				const conversationId = snap.conversationId ?? undefined;
				if (!conversationId) {
					ui?.notify("no Antigravity conversation bound yet; run a turn first.", "warning");
					return;
				}
				const dir = agyConversationDir(conversationId);
				const parsedTasksArgs = parseTasksArgs(args);

				// /agy tasks tail <id>: last bytes of one task log into chat.
				// Resolved against the scanned list, not a rebuilt filename:
				// the id->filename convention must not live in two places.
				if (parsedTasksArgs.tail !== null) {
					const id = parsedTasksArgs.tail;
					if (id === "invalid") {
						ui?.notify("usage: /agy tasks tail <id>. /agy tasks lists them.", "warning");
						return;
					}
					const tasks = await listAgyTasks(dir);
					const task = tasks.find((t) => t.id === id);
					if (!task) {
						ui?.notify(`no task #${id} in this conversation. /agy tasks lists them.`, "warning");
						return;
					}
					const tail = await tailAgyTaskLog(task.logPath);
					if (tail === "") {
						ui?.notify(`task #${id} has no readable log.`, "warning");
						return;
					}
					const lines = tail.split("\n");
					const body = lines.length > 40 ? `…\n${lines.slice(-40).join("\n")}` : tail;
					ui?.notify(`task #${id} tail:\n${body}`, "info");
					return;
				}

				// Dashboard form; r rescans by re-listing fresh.
				let tasks = await listAgyTasks(dir);
				if (tasks.length === 0) {
					ui?.notify("no background tasks recorded for this conversation.", "info");
					return;
				}
				if (!ui) {
					const lines = tasks.map((t) => {
						const state = t.livenessKnown ? (t.active ? "ACTIVE" : "idle") : "liveness?";
						return `#${t.id}  ${state}  ${t.bytes}B`;
					});
					console.log([`antigravity tasks (${tasks.length}):`, ...lines].join("\n"));
					return;
				}
				for (;;) {
					const action = await showTasksBrowser(ui, tasks, tasks[0]?.livenessKnown ?? false);
					if (action.type === "rescan") {
						tasks = await listAgyTasks(dir);
						if (tasks.length === 0) {
							ui?.notify("no background tasks recorded for this conversation.", "info");
						}
						continue;
					}
					break;
				}
				return;
			}
			if (sub === "artifacts") {
				const snap = ctx.acpDriver.snapshot();
				const conversationId = snap.conversationId ?? undefined;
				if (!conversationId) {
					ui?.notify("no Antigravity conversation bound yet; run a turn first.", "warning");
					return;
				}
				const dir = agyConversationDir(conversationId);
				const rest = (args ?? "").trim().split(/\s+/).slice(1);
				const openWord = rest[0]?.toLowerCase();

				// /agy artifacts open <name|index>: direct open, no overlay.
				if (openWord === "open") {
					const artifacts = await listAgyArtifacts(dir);
					if (artifacts.length === 0) {
						ui?.notify("no artifacts in this conversation.", "info");
						return;
					}
					const target = rest.slice(1).join(" ").trim();
					if (target === "") {
						ui?.notify("usage: /agy artifacts open <name|index>. /agy artifacts lists them.", "warning");
						return;
					}
					const byIndex = /^\d+$/.test(target) ? Number(target) : undefined;
					const artifact =
						byIndex !== undefined
							? artifacts[byIndex]
							: artifacts.find((a) => a.name.toLowerCase() === target.toLowerCase()) ??
								(artifacts.filter((a) => a.name.toLowerCase().includes(target.toLowerCase())).length === 1
									? artifacts.find((a) => a.name.toLowerCase().includes(target.toLowerCase()))
									: undefined); // ambiguous or no match
					if (!artifact) {
						ui?.notify(`no unique artifact matches ${JSON.stringify(target)}. /agy artifacts lists them.`, "warning");
						return;
					}
					const openCmd = artifactOpenCommand();
					if (!openCmd) {
						ui?.notify(`no file-open handler for ${process.platform}; the file is at ${artifact.absolutePath}`, "warning");
						return;
					}
					const opener = spawn(openCmd.cmd, [artifact.absolutePath], { detached: true, stdio: "ignore", shell: false });
					opener.on("error", () => {});
					opener.unref();
					ui?.notify(`opened ${artifact.name}`, "info");
					return;
				}

				// Browser loop; r rescans by re-listing fresh. The first scan is
				// reused so the emptiness gate does not cost a second readdir pass.
				let artifacts = await listAgyArtifacts(dir);
				if (artifacts.length === 0) {
					ui?.notify("no artifacts in this conversation (media dirs appear once agy generates or receives files).", "info");
					return;
				}
				if (!ui) {
					// Headless: no overlay is possible; print the indexed list.
					const lines = artifacts.map((a, i) => `${i}  ${a.name} (${a.kind}, ${a.bytes}B)`);
					console.log([`antigravity artifacts (${artifacts.length}):`, ...lines].join("\n"));
					return;
				}
				for (;;) {
					const action = await showArtifactsBrowser(ui, artifacts);
					if (action.type === "rescan") {
						artifacts = await listAgyArtifacts(dir);
						continue;
					}
					if (action.type === "open") {
						const openCmd = artifactOpenCommand();
						if (!openCmd) {
							ui.notify(`no file-open handler for ${process.platform}.`, "warning");
							continue;
						}
						const opener = spawn(openCmd.cmd, [action.artifact.absolutePath], { detached: true, stdio: "ignore", shell: false });
						opener.on("error", () => {});
						opener.unref();
					}
					break;
				}
				return;
			}
			if (sub === "quota") {
				// Quota lives in the CLI's Google identity. A pure-ACP install
				// without the CLI is a supported shape; say what is missing instead
				// of rendering a fetch failure.
				const bin = resolveAgyBinary();
				if (!isAgyInstalled(bin)) {
					ui?.notify(
						"quota comes from the agy CLI, which is not installed. ACP-only setups can install the CLI separately (same Google account) to see subscription quota (/agy doctor shows what IS available).",
						"warning",
					);
					return;
				}
				// /usage answers in ~10s live; surface the wait instead of a dead
				// command line.
				ui?.setStatus("agy-quota", "checking agy quota…");
				try {
					const report = await fetchAgyQuota(bin);
					if (report === undefined) {
						ui?.notify("quota unavailable: agy did not return a /usage payload (see /agy doctor for binary health).", "warning");
						return;
					}
					ui?.notify(formatAgyQuotaReport(report), "info");
				} finally {
					ui?.setStatus("agy-quota", undefined);
				}
				return;
			}
			if (sub === "subagents") {
				const entries = ctx.roster.snapshot();
				if (entries.length === 0) {
					ui?.notify("antigravity subagents: none tracked this session\n\nagy spawns subagents as ordinary tool steps; they appear here once a turn uses them.", "info");
					return;
				}
				ui?.notify(formatSubagentRoster(entries), "info");
				return;
			}
			if (sub === "permissions") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ skipPermissions: val === "on" });
					const warn = next.skipPermissions ? "\nWARNING: agy can now run arbitrary commands without review." : "";
					ui?.notify(`permissions: ${next.skipPermissions ? "auto-approved (DANGEROUS)" : "prompt"}${warn}`, next.skipPermissions ? "warning" : "info");
				} else {
					ui?.notify(`permissions: ${loadConfig().skipPermissions ? "auto-approved (DANGEROUS)" : "prompt in Pi, reject when headless"}\nusage: /agy permissions on|off\n(off: agy requests open a Pi dialog; headless runs reject them)`, "info");
				}
				return;
			}
			if (sub === "bridge") {
				if (val === "all" || val === "mcp" || val === "none" || val === "codemode") {
					const next = saveConfig({ bridgeTools: val });
					ui?.notify(
						ctx.getMcpPort() === null
							? `bridge ${next.bridgeTools}. The bridge server is not running; /reload to apply.`
							: `bridge ${next.bridgeTools}. The active catalog and call guard update now; ACP may keep cached tool schemas until a session reloads or an agy process restarts (/reload applies it).`,
						"info",
					);
					if (val === "codemode" && !pi.getActiveTools().includes("codemode")) {
						ui?.notify(
							"pi's codemode tool is inactive, so the engine sees an all-mode catalog and no codemode note. Activate it first: --tools codemode, the defaultTools setting, or /tools.",
							"warning",
						);
					}
				} else {
					ui?.notify(`bridge: ${loadConfig().bridgeTools}\nusage: /agy bridge all|mcp|codemode|none\n  all: active pi tools except the core builtins (ACP declares the seven defaults directly; pi 1.x builtin MCP and tool_search tools are bridged; pi's codemode tool, when active, is declared directly for batched Pi tool scripts). mcp: active pi-mcp-adapter tools, pi 1.x builtin MCP and tool_search tools + skills. codemode: the codemode tool + info/call pair only (pi's codemode tool must be active; without it this behaves like all, minus ACP's direct builtins). none: no pi tools (an active approval gate still runs the listener gate-only).`, "info");
				}
				return;
			}
			if (sub === "tools") {
				const name = (args ?? "").trim().split(/\s+/).slice(2).join(" ");
				if (val === "reset") {
					ctx.hiddenBridgeTools.clear();
					ui?.notify("Antigravity tool visibility reset for this Pi session. Pi's active tools are unchanged.", "info");
				} else if ((val === "hide" || val === "show") && name) {
					if (!pi.getAllTools().some((tool) => tool.name === name)) {
						ui?.notify(`Unknown Pi tool: ${name}`, "error");
						return;
					}
					if (val === "hide") ctx.hiddenBridgeTools.add(name);
					else ctx.hiddenBridgeTools.delete(name);
					ui?.notify(`${name}: ${val === "hide" ? "hidden from Antigravity" : "visible if active in Pi"}. No MCP config changed.`, "info");
				} else {
					ui?.notify(`Exposed active Pi tools: ${ctx.bridgeTools().map((tool) => tool.name).join(", ") || "(none)"}\nHidden in this session: ${[...ctx.hiddenBridgeTools].join(", ") || "(none)"}\n/agy tools hide|show <exact Pi tool name> | reset\nUse Pi's /mcp or pi.setActiveTools() to change the underlying active tools.`, "info");
				}
				return;
			}
			if (sub === "digest") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ digest: val === "on" });
					ui?.notify(
						next.digest
							? "digest on. pi-side context ships when the delta is non-empty (fresh-conversation handoff, other-provider turns, pi-side tool runs, compaction summaries), each piece once. Pure antigravity sessions keep byte-stable prompts."
							: "digest off. agy prompts contain only your message; a conversation opened mid-session starts without prior pi-side context.",
						"info",
					);
				} else {
					ui?.notify(`digest: ${loadConfig().digest ? "on" : "off"}\nusage: /agy digest on|off`, "info");
				}
				return;
			}
			if (sub === "system-prompt") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ systemPrompt: val === "on" });
					ui?.notify(
						next.systemPrompt
							? "system-prompt on. pi's system prompt (incl. global and project AGENTS.md) is prepended to the first prompt of each new agy conversation. Existing conversations keep the version they started with."
							: "system-prompt off. agy runs on its own system prompt; pi instructions and AGENTS.md files are not sent.",
						"info",
					);
				} else {
					ui?.notify(`system-prompt: ${loadConfig().systemPrompt ? "on" : "off"}\nusage: /agy system-prompt on|off`, "info");
				}
				return;
			}

			// No subcommand: print status, or open the picker in TUI. The old
			// "status" alias is retired; /agy doctor is the one status surface.
			if (sub) {
				const pointer = sub === "status" ? "/agy status was removed; use /agy doctor.\n" : "";
				ui?.notify(`${pointer}unknown subcommand: ${sub}\n${statusText(ctx)}`, "warning");
				return;
			}

			if (mode !== "tui" || !ui) {
				ui?.notify(statusText(ctx), "info");
				return;
			}

			await openAgyPicker(ui, ctx);
		},
	});
}

/** Interactive settings picker (TUI only). Rows: the runtime config surface
 *  (mode, permissions, model, thinking, bridge, digest, system prompt) plus
 *  the engine row, which resolves the menu on Enter and opens the same
 *  picker modal as /agy engine (self-service binary + auth setup for acp). */
async function openAgyPicker(ui: ExtensionUIContext, ctx: AgyCommandCtx): Promise<void> {
	const config = loadConfig();
	const pending: PendingConfig = {};

	const rows: DialogRow[] = [
{
			id: "mode",
			label: "Execution mode",
			description:
				"accept-edits: agy applies edits directly. plan: provider turns are REFUSED (the CLI cannot enforce review-only, upstream #1181). Takes effect next turn.",
			currentValue: config.mode,
			values: ["accept-edits", "plan"],
		},
		{
			id: "readonly",
			label: "Read-only provider turns",
			description:
				"on: provider turns are REFUSED (fail-closed; the CLI has no review-only enforcement on any path). Enforce read-only in the host instead.",
			currentValue: config.readOnly ? "on" : "off",
			values: ["off", "on"],
		},
		{
			id: "permissions",
			label: "Permissions",
			description:
				"auto-approved: every agy permission request is allowed (DANGEROUS). prompt: requests open a Pi dialog, or are rejected at once when Pi is headless.",
			currentValue: config.skipPermissions ? "auto-approved" : "prompt",
			values: ["auto-approved", "prompt"],
		},
		{
			id: "bridge",
			label: "Bridge tools",
			description:
				"Which pi tools the MCP bridge exposes to agy. all (default): every pi tool except the core builtins; pi 1.x builtin MCP and tool_search tools ride the proxied pair, pi's codemode tool (when active) is declared directly, and the builtins (read, ls, grep, find, edit, write, bash) are declared directly so long commands ride the poll machinery. mcp: pi-mcp-adapter tools, pi 1.x builtin MCP and tool_search tools + skills. codemode: the codemode tool + info/call pair only (pi's codemode tool must be active, e.g. --tools codemode). none: no pi tools (an active approval gate still runs the listener gate-only).",
			currentValue: config.bridgeTools,
			values: ["all", "mcp", "codemode", "none"],
		},
		{
			id: "turn-cap",
			label: "Turn time cap",
			description:
				"Max minutes for ONE agy turn before the bridge kills it. Default: no cap on an interactive pi (abort with Esc), 20 headless. 0 disables; 1-1440 enables the gate. Free type via /agy timeout <minutes|off> or config.json. Takes effect next turn.",
			currentValue: String(config.turnTimeoutMin),
			values: ["0", "1", "5", "10", "15", "30", "60", "120", "360", "720", "1440"],
		},
		{
			id: "digest",
			label: "Context digest",
			description:
				"Ship pi-side context (handoffs, other-provider turns, compactions) to agy when the delta is non-empty. Pure antigravity sessions keep byte-stable prompts.",
			currentValue: config.digest ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "system-prompt",
			label: "System prompt",
			description:
				"Prepend pi's system prompt (incl. AGENTS.md files) to the first prompt of each new agy conversation.",
			currentValue: config.systemPrompt ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "acp-session-timeout",
			label: "ACP session timeout (ms)",
			description:
				"Timeout in ms for ACP session/new, session/load, and session/close. Default 20000 (20s). Raise only on slow/proxied networks; custom values (1000-300000) can be set in config.json or AGY_ACP_SESSION_TIMEOUT_MS.",
			currentValue: String(config.acp.sessionTimeoutMs),
			values: ["20000", "30000", "45000", "60000", "90000"],
		},
		{
			id: "acp-session-retry",
			label: "ACP session/new retry (advanced)",
			description:
				"WARNING: disabled by default. Retries session/new once on silent timeout while agy acp is alive. Doubles total wait time on dead networks and may not recover if agy's internal socket is wedged.",
			currentValue: config.acp.sessionRetryOnTimeout ? "on" : "off",
			values: ["off", "on"],
		},
	];

	await ui.custom<string | undefined>(
		(host, theme, _kb, done) => {
			const menu = new DialogMenu(
				host,
				theme,
				{
					title: "Antigravity provider",
					subtitle: `Config file: ${configPath()} — changes save when the dialog closes`,
					rows,
					footer: "↑↓ navigate · Enter/Space cycle · Type to search · Esc close",
					onChange: (id, newValue) => {
						if (id === "mode") {
							pending.mode = newValue as AgyMode;
						} else if (id === "readonly") {
							pending.readOnly = newValue === "on";
						} else if (id === "permissions") {
							pending.skipPermissions = newValue === "auto-approved";
						} else if (id === "bridge") {
							pending.bridgeTools = newValue as BridgeTools;
						} else if (id === "turn-cap") {
							pending.turnTimeoutMin = Number(newValue);
						} else if (id === "digest") {
							pending.digest = newValue === "on";
						} else if (id === "system-prompt") {
							pending.systemPrompt = newValue === "on";
						} else if (id === "acp-session-timeout") {
							pending.acp = {
								...pending.acp,
								sessionTimeoutMs: Number(newValue),
							};
						} else if (id === "acp-session-retry") {
							pending.acp = {
								...pending.acp,
								sessionRetryOnTimeout: newValue === "on",
							};
						}
					},
				},
				(rowId) => done(rowId),
			);
			return {
				render: (w: number) => menu.render(w),
				invalidate: () => menu.invalidate(),
				handleInput: (data: string) => {
					menu.handleInput(data);
					host.requestRender();
				},
			};
		},
		{ ...DIALOG_OPTIONS, blocked: dialogBlocked("Antigravity provider") },
	);

	if (Object.keys(pending).length === 0) return;

	// Plan cannot be enforced on provider turns (google-antigravity/antigravity-cli#1181);
	// refuse the combination.
	const nextMode = pending.mode ?? config.mode;
	if (nextMode === "plan") {
		ui.notify(
			"plan cannot be enforced on provider turns (google-antigravity/antigravity-cli#1181); provider plan turns are disabled. /agy mode accept-edits.",
			"warning",
		);
		return;
	}

	try {
		const next = saveConfig(pending);
		const changed = [
			pending.mode ? `mode=${next.mode}` : null,
			pending.readOnly !== undefined ? `readOnly=${next.readOnly ? "on" : "off"}` : null,
			pending.skipPermissions !== undefined
				? `permissions=${next.skipPermissions ? "auto-approved" : "prompt"}`
				: null,
			pending.bridgeTools !== undefined ? `bridge=${next.bridgeTools}` : null,
			pending.digest !== undefined ? `digest=${next.digest ? "on" : "off"}` : null,
			pending.systemPrompt !== undefined ? `system-prompt=${next.systemPrompt ? "on" : "off"}` : null,
			pending.turnTimeoutMin !== undefined ? `turn cap=${next.turnTimeoutMin === 0 ? "off" : `${next.turnTimeoutMin}m`}` : null,
			pending.acp?.sessionTimeoutMs !== undefined ? `ACP session timeout=${next.acp.sessionTimeoutMs}ms` : null,
			pending.acp?.sessionRetryOnTimeout !== undefined
				? `ACP session/new retry=${next.acp.sessionRetryOnTimeout ? "on" : "off"}`
				: null,
		]
			.filter(Boolean)
			.join(", ");
		ui.notify(`Saved: ${changed}`, "info");
	} catch (err) {
		ui.notify(
			`Failed to save config: ${err instanceof Error ? err.message : String(err)}`,
			"error",
		);
	}
}
