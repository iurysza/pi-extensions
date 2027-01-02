/**
 * Runs Pi's compaction on a dedicated model (for example a cheap Haiku), and can
 * write the summary in the background before Pi needs it.
 *
 * Copied from pi-compaction-model 0.1.0 by JMHSV (MIT, see LICENSE):
 * https://github.com/JMHSV/pi-compaction-model
 * Configure with `compactionModel` in ~/.pi/agent/settings.json, or `/compact-model settings`,
 * which saves to pi-compaction-model.json.
 * Falls back to the session model when every configured model fails.
 * See ai-artifacts/specs/2026-12-25-background-compaction.md.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { contextLimit, driftReason, keptTokens, latestCompaction, settle, shouldPrepare, staleReason, type Job, type State } from "./background.js";
import { loadConfig, overridesPath, parseModelReference, readOverrides, SETTINGS_CHANGED_EVENT, type CompactionModelConfig, type LoadedConfig } from "./config.js";
import { decorateSummary, firstUserText, overThreshold, stripAdditions } from "./policy.js";
import { addDetails, createFileOps, fileLists, formatFileLists, prepareBranch, type Preparation } from "./prepare.js";
import { findPromptPreset } from "./presets.js";
import { runModels, untilAborted, type Attempt, type RunOutcome } from "./run-models.js";
import { loadPrompt, summarize } from "./summarize.js";
import { clearDeadLock } from "./exit-lock.mjs";
import { ENTRY_TYPE, reportParts, runningParts, UNUSED_ENTRY_TYPE, type CardStyle, type CompactionReport, type UnusedSummary } from "./report.js";
import { ExpandedCard, WidthAwareLines } from "../tool-presentation/tidy/cards/card.js";
import { loadTidyExpandedMaxLines, loadTidyIcons, loadTidyMode } from "../tool-presentation/tidy/config.js";

const STATUS_KEY = "compaction-model";
// Set in the detached exit-compaction process, so it never spawns another one.
const EXIT_CHILD = process.env.PI_COMPACT_ON_EXIT_CHILD === "1";
const EXIT_RUNNER = fileURLToPath(new URL("./exit-compact.mjs", import.meta.url));

// Kept for headless runs; the TUI shows a transcript line and a notice instead.
function warn(message: string, error?: unknown): void {
  if (process.stdout.isTTY) return;
  if (error === undefined) console.warn(`[pi-compaction-model] ${message}`);
  else console.warn(`[pi-compaction-model] ${message}`, error);
}

type Report = CompactionReport;

/** A finished summary, before the first message, file lists and pointer are added. */
interface Written {
  text: string;
  name: string;
  model: string;
  usage?: Awaited<ReturnType<typeof summarize>>["usage"];
  attempts: Attempt[];
  elapsedMs: number;
  /** Files seen when the summary was prepared. */
  fileOps: Preparation["fileOps"];
}

export default function compactionModel(pi: ExtensionAPI): void {
  // One compaction runs at a time per session; this carries the hook's outcome to the result events.
  let pending: Report | undefined;
  // True while a compaction we started for hardThresholdPercent is running.
  let thresholdRun = false;
  let state: State<Written> = { kind: "idle" };
  // The running job. It has its own controller, so stopping the agent does not stop it.
  let live: { controller: AbortController; done: Promise<void>; name: string } | undefined;
  let lastError: string | undefined;
  // Event-bus listeners get no context, so keep the session's own.
  let sessionCtx: ExtensionContext | undefined;
  const counts = { applied: 0, unused: 0 };
  const warned = new Set<string>();

  // Read tidy's settings per render, so /tidy icons, mode and lines apply at once.
  const style = (expanded = false): CardStyle => ({ expanded, icons: loadTidyIcons(), mode: loadTidyMode() });

  // Settings are read every turn, so each problem is reported once per session.
  const configWarning = (ctx: ExtensionContext) => (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    if (ctx.hasUI) ctx.ui.notify(`compactionModel: ${message}`, "warning");
    else console.warn(`[pi-compaction-model] ${message}`);
  };
  const load = (ctx: ExtensionContext) => loadConfig(ctx, configWarning(ctx));

  pi.registerEntryRenderer<Report>(ENTRY_TYPE, (entry, options, theme) => {
    const report = entry.data;
    if (!report) return undefined;
    const background = (text: string) => theme.bg(report.kind === "used" ? "toolSuccessBg" : "toolErrorBg", text);
    return new ExpandedCard(() => reportParts(report, style(options.expanded)), background, loadTidyExpandedMaxLines);
  });

  const record = (report: Report) => pi.appendEntry<Report>(ENTRY_TYPE, report);

  function showState(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const text = state.kind === "preparing" || state.kind === "ready" ? `summary: ${state.kind}` : undefined;
    ctx.ui.setStatus(STATUS_KEY, text && ctx.ui.theme.fg("dim", text));
  }

  /** Show the progress card until the returned function is called. */
  function showProgress(ctx: ExtensionContext, running: { reason: string; tokensBefore: number }, name: () => string): () => void {
    if (!ctx.hasUI) return () => {};
    const started = Date.now();
    ctx.ui.setStatus(STATUS_KEY, `compacting with ${name()}…`);
    ctx.ui.setWidget(STATUS_KEY, (tui, theme) => {
      const timer = setInterval(() => tui.requestRender(), 1000);
      const card = new WidthAwareLines(
        () => runningParts({ ...running, name: name(), elapsedMs: Date.now() - started }, style()).head,
        (text) => theme.bg("toolPendingBg", text),
      );
      return Object.assign(card, { dispose: () => clearInterval(timer) });
    });
    return () => {
      showState(ctx);
      ctx.ui.setWidget(STATUS_KEY, undefined);
    };
  }

  /** Write a summary with the first configured model that works. */
  async function write(
    ctx: ExtensionContext,
    config: CompactionModelConfig,
    preparation: Preparation,
    options: { signal: AbortSignal; instructions?: string; onModel?: (name: string) => void },
  ): Promise<RunOutcome<Written>> {
    const started = Date.now();
    const prompt = loadPrompt(config, configWarning(ctx));
    // Our blocks are added again when the summary is applied; keep them out of the model's input.
    const previousSummary = preparation.previousSummary && stripAdditions(preparation.previousSummary);
    const outcome = await runModels(config.models, { timeoutMs: config.attemptTimeoutSeconds * 1000, signal: options.signal }, async (entry, signal) => {
      const reference = parseModelReference(entry.model);
      if (!reference) throw new Error(`invalid model '${entry.model}', expected provider/model`);
      const model = ctx.modelRegistry.find(reference.provider, reference.modelId);
      if (!model) throw new Error(`model not found: ${entry.model}`);
      const name = model.name || model.id;
      options.onModel?.(name);
      const { summary, usage } = await summarize({
        registry: ctx.modelRegistry,
        model,
        thinking: entry.thinking,
        preparation: { ...preparation, previousSummary },
        prompt,
        instructions: options.instructions,
        signal,
        sessionId: `${ctx.sessionManager.getSessionId()}:compact`,
      });
      return { text: summary, usage, name };
    });
    if (outcome.kind !== "done") return outcome;
    const { value, model, attempts } = outcome;
    return { ...outcome, value: { ...value, model, attempts, elapsedMs: Date.now() - started, fileOps: preparation.fileOps } };
  }

  /** Forget the background summary, and record that it was not used. */
  function drop(ctx: ExtensionContext, why: string): void {
    const dropped = state;
    const job = live;
    state = { kind: "idle" };
    live = undefined;
    if (dropped.kind !== "ready" && dropped.kind !== "preparing") return;
    job?.controller.abort();
    if (dropped.kind === "ready") counts.unused++;
    pi.appendEntry<UnusedSummary>(UNUSED_ENTRY_TYPE, {
      state: dropped.kind,
      why,
      ...(dropped.kind === "ready" ? { model: dropped.result.model } : {}),
      startedTokens: dropped.job.startedTokens,
      ageMs: Date.now() - dropped.job.startedAt,
    });
    showState(ctx);
  }

  function prepareInBackground(ctx: ExtensionContext, { config, compaction }: LoadedConfig, tokens: number): boolean {
    const branch = ctx.sessionManager.getBranch();
    const preparation = prepareBranch(branch, compaction, tokens);
    if (!preparation) return false;
    const job: Job = {
      tipId: branch.at(-1).id,
      compactionId: latestCompaction(branch)?.id,
      firstKeptEntryId: preparation.firstKeptEntryId,
      startedAt: Date.now(),
      startedTokens: tokens,
    };
    const controller = new AbortController();
    const current = { controller, name: config.models[0].model, done: Promise.resolve() };
    const finish = (outcome: Parameters<typeof settle<Written>>[2]) => {
      // Dropped while it ran, perhaps with its session: touch nothing.
      if (controller.signal.aborted) return;
      state = settle(state, job, outcome, Date.now());
      if (outcome.kind === "failed") lastError = outcome.error;
      showState(ctx);
    };
    state = { kind: "preparing", job };
    live = current;
    showState(ctx);
    current.done = write(ctx, config, preparation, { signal: controller.signal, onModel: (name) => { current.name = name; } }).then(
      (outcome) => {
        if (outcome.kind === "done") finish({ kind: "done", result: outcome.value });
        else if (outcome.kind === "failed") finish(outcome);
      },
      (error) => finish({ kind: "failed", error: error instanceof Error ? error.message : String(error), attempts: [] }),
    );
    return true;
  }

  /** `/compact-model prepare`: write the summary now, at any context size. */
  function prepareNow(ctx: ExtensionContext): void {
    const loaded = load(ctx);
    if (!loaded || loaded.config.reasons.length === 0) {
      ctx.ui.notify("Custom compaction is off, so there is no summary to prepare. Turn it on with /compact-model settings.", "warning");
      return;
    }
    if (state.kind === "preparing" || state.kind === "ready") {
      const branch = ctx.sessionManager.getBranch();
      const stale = staleReason(state.job, branch)
        ?? (state.kind === "ready" ? driftReason(keptTokens(branch, state.job.firstKeptEntryId).turns, loaded.compaction.keepRecentTokens) : undefined);
      if (stale) drop(ctx, stale);
      else {
        ctx.ui.notify(state.kind === "ready" ? "The compaction summary is ready. The next compaction uses it." : "The compaction summary is already being prepared.", "info");
        return;
      }
    }
    if (!prepareInBackground(ctx, loaded, ctx.getContextUsage()?.tokens ?? 0)) {
      ctx.ui.notify("Nothing to prepare yet: the recent turns that compaction keeps are the whole session.", "info");
      return;
    }
    ctx.ui.notify(`Preparing the compaction summary with ${loaded.config.models[0].model}. You can keep working.`, "info");
    const job = live;
    void job.done.then(() => {
      if (live === job && state.kind === "cooldown") ctx.ui.notify(`Could not prepare the compaction summary: ${state.error}`, "warning");
    });
  }

  pi.events.on(SETTINGS_CHANGED_EVENT, () => {
    if (!sessionCtx) return;
    // Problems with the old settings may be fixed, and new ones deserve their own warning.
    warned.clear();
    drop(sessionCtx, "settings changed");
    showState(sessionCtx);
  });

  /** Turn a written summary into Pi's result, and keep the report for session_compact. */
  function apply(
    ctx: ExtensionContext,
    event: SessionBeforeCompactEvent,
    written: Written,
    extra: { reason: string; firstKeptEntryId: string; prepared?: { agoMs: number; waitedMs: number } },
  ) {
    const usage = written.usage;
    const tokensBefore = event.preparation.tokensBefore;
    pending = {
      kind: "used",
      model: written.model,
      name: written.name,
      reason: extra.reason,
      sessionModel: sessionModelName(ctx),
      tokensBefore,
      keepRecentTokens: event.preparation.settings?.keepRecentTokens,
      summaryTokens: usage?.output,
      inputTokens: usage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined,
      elapsedMs: written.elapsedMs,
      attempts: written.attempts,
      ...(extra.prepared ? { prepared: extra.prepared, keptTokens: keptTokens(event.branchEntries, extra.firstKeptEntryId).turns } : {}),
    };
    // Pi does not trust file lists from extensions, so carry over the ones we stored last time.
    const earlier = createFileOps();
    addDetails(latestCompaction(event.branchEntries)?.details, earlier);
    // event.preparation also holds what other extensions added, such as pi-agy-acp's native file activity.
    const files = fileLists([earlier, written.fileOps, event.preparation.fileOps]);
    const summary = decorateSummary(
      `${written.text}${formatFileLists(files)}`,
      firstUserText(event.branchEntries),
      ctx.sessionManager.getSessionFile(),
    );
    // Stored with the compaction entry, so old sessions show which model wrote each summary.
    const details = { ...files, compactedBy: written.model, compactionMs: written.elapsedMs };
    return { compaction: { summary, firstKeptEntryId: extra.firstKeptEntryId, tokensBefore, usage, details } };
  }

  pi.on("session_before_compact", async (event, ctx) => {
    pending = undefined;
    const reason = thresholdRun ? "threshold" : event.reason;
    const loadForReason = () => {
      const loaded = load(ctx);
      return loaded?.config.reasons.includes(reason) ? loaded : null;
    };
    const loaded = loadForReason();
    if (!loaded) return;
    let { config, compaction } = loaded;
    const running = { reason, tokensBefore: event.preparation.tokensBefore ?? 0 };
    const fallback = (error: string, attempts: Attempt[]) => {
      const why = `${attempts.length > 1 ? "every model failed" : config.models[0].model + " failed"}: ${error}`;
      lastError = error;
      warn(`${why}. Using Pi's active model.`);
      pending = { kind: "fallback", model: config.models[0].model, reason, sessionModel: sessionModelName(ctx), why, attempts };
    };

    // The prepared summary knows nothing about instructions typed after /compact.
    if (event.customInstructions?.trim()) drop(ctx, "/compact had instructions");
    if (state.kind === "preparing" || state.kind === "ready") {
      const stale = staleReason(state.job, event.branchEntries);
      if (stale) drop(ctx, stale);
    }

    // Read through a function: the state changes while we wait, which TypeScript cannot see.
    const now = (): State<Written> => state;
    const waitStarted = Date.now();
    if (now().kind === "preparing" && live) {
      const job = live;
      const hide = showProgress(ctx, running, () => job.name);
      try {
        await untilAborted(job.done, event.signal);
      } catch {
        // Only the wait was cancelled. The job goes on, for the next compaction.
        return;
      } finally {
        hide();
      }
      const settled = now();
      if (settled.kind === "cooldown") return fallback(settled.error, settled.attempts);
      if (settled.kind === "idle") {
        // Dropped while we waited, most likely by a settings change: use the new settings.
        const reloaded = loadForReason();
        if (!reloaded) return;
        ({ config, compaction } = reloaded);
      }
    }
    const ready = now();
    if (ready.kind === "ready") {
      const { job, result } = ready;
      const kept = keptTokens(event.branchEntries, job.firstKeptEntryId);
      const size = result.usage?.output || Math.ceil(result.text.length / 4);
      const contextWindow = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
      const fits = contextWindow <= 0 || kept.turns + kept.system + size < contextLimit(contextWindow, config.hardThresholdPercent, compaction);
      if (!fits) {
        drop(ctx, "it no longer fits");
      } else {
        const keepRecent = event.preparation.settings?.keepRecentTokens ?? compaction.keepRecentTokens;
        const freshKept = reason === "manual"
          ? keptTokens(event.branchEntries, event.preparation.firstKeptEntryId).turns
          : undefined;
        const drift = driftReason(kept.turns, keepRecent, { manual: reason === "manual", freshKeptTokens: freshKept });
        if (drift) {
          drop(ctx, drift);
        } else {
          const waitedMs = Date.now() - waitStarted;
          return apply(ctx, event, result, { reason, firstKeptEntryId: job.firstKeptEntryId, prepared: { agoMs: Date.now() - ready.readyAt, waitedMs } });
        }
      }
    }

    let name = config.models[0].model;
    let hide: (() => void) | undefined;
    try {
      const outcome = await write(ctx, config, event.preparation, {
        signal: event.signal,
        instructions: event.customInstructions,
        onModel: (next) => { name = next; hide ??= showProgress(ctx, running, () => name); },
      });
      if (outcome.kind === "aborted") return;
      if (outcome.kind === "failed") return fallback(outcome.error, outcome.attempts);
      return apply(ctx, event, outcome.value, { reason, firstKeptEntryId: event.preparation.firstKeptEntryId });
    } finally {
      hide?.();
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const report = pending;
    pending = undefined;
    if (report?.kind === "used" && report.prepared && event.fromExtension) {
      counts.applied++;
      state = { kind: "idle" };
      live = undefined;
      showState(ctx);
    } else {
      drop(ctx, "another summary was used");
    }
    if (!report) return;
    // A later extension may have replaced our summary; only claim the ones we wrote.
    if (report.kind === "used" && !event.fromExtension) return;
    record(report);
    if (report.kind === "fallback" && ctx.hasUI) ctx.ui.notify(`Compaction fell back to the session model: ${report.why}`, "warning");
  });

  pi.on("turn_end", async (event, ctx) => {
    if (EXIT_CHILD) return;
    // Do not start work for a run the user just stopped.
    if (event.message.role === "assistant" && (event.message.stopReason === "aborted" || event.message.stopReason === "error")) return;
    const loaded = load(ctx);
    if (!loaded || !loaded.config.reasons.includes("threshold")) return;
    // Nothing would ever ask for the summary.
    if (!loaded.compaction.enabled && loaded.config.hardThresholdPercent === undefined) return;
    // A summary for a branch the user left, or one that has drifted far behind, must not block a new one.
    if (state.kind === "preparing" || state.kind === "ready") {
      const branch = ctx.sessionManager.getBranch();
      const stale = staleReason(state.job, branch)
        ?? (state.kind === "ready" ? driftReason(keptTokens(branch, state.job.firstKeptEntryId).turns, loaded.compaction.keepRecentTokens) : undefined);
      if (stale) drop(ctx, stale);
    }
    const usage = ctx.getContextUsage();
    if (shouldPrepare(state, usage, loaded.config.backgroundThresholdPercent)) prepareInBackground(ctx, loaded, usage.tokens);
  });

  /** Whether the context is over hardThresholdPercent now, going by a reply newer than the last compaction. */
  function overHardThreshold(ctx: ExtensionContext): boolean {
    // Nothing was added since the last compaction. When something was, Pi reports unknown usage until
    // the next successful reply, so overThreshold is false after an aborted or failed turn too.
    if (ctx.sessionManager.getLeafEntry()?.type === "compaction") return false;
    const loaded = load(ctx);
    return !!loaded && overThreshold(ctx.getContextUsage(), loaded.config.hardThresholdPercent);
  }

  // Pi compacts mid-run when its reserveTokens says so. This covers models without that override, once the agent is idle.
  pi.on("agent_end", async (_event, ctx) => {
    if (EXIT_CHILD || thresholdRun || !overHardThreshold(ctx)) return;
    thresholdRun = true;
    const startWhenIdle = (tries: number) => {
      if (!ctx.isIdle()) {
        if (tries > 0) setTimeout(() => startWhenIdle(tries - 1), 250);
        else thresholdRun = false;
        return;
      }
      // Pi runs its own threshold check after agent_end, so it may have compacted while we waited.
      if (!overHardThreshold(ctx)) {
        thresholdRun = false;
        return;
      }
      ctx.compact({
        onComplete: () => { thresholdRun = false; },
        onError: () => { thresholdRun = false; },
      });
    };
    setTimeout(() => startWhenIdle(40), 0);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    drop(ctx, `session ended (${event.reason})`);
    sessionCtx = undefined;
    // On quit, compact large sessions in a detached process, so a resume days later starts small.
    // Interactive quits only: subagents, scripts and RPC clients run in other modes.
    if (EXIT_CHILD || event.reason !== "quit" || ctx.mode !== "tui") return;
    const min = load(ctx)?.config.compactOnExitMinTokens;
    const tokens = ctx.getContextUsage()?.tokens;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!min || !tokens || tokens < min || !sessionFile || !existsSync(sessionFile)) return;
    if (ctx.sessionManager.getLeafEntry()?.type === "compaction") return;
    startExitCompaction(sessionFile, ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionCtx = ctx;
    const sessionFile = ctx.sessionManager.getSessionFile();
    // A runner that died leaves its lock behind; only a live one is worth a warning.
    if (ctx.hasUI && sessionFile && clearDeadLock(`${sessionFile}.compacting`) === "held") {
      ctx.ui.notify("This session is still being compacted in the background. Wait for it to finish before you continue, or the two writers may clash.", "warning");
    }
  });

  pi.on("session_compact_failed", async (event) => {
    const report = pending;
    pending = undefined;
    if (!report || event.aborted) return;
    record({ kind: "failed", model: report.model, reason: event.reason, sessionModel: report.sessionModel, why: event.errorMessage ?? "unknown error", attempts: report.attempts });
  });

  pi.registerCommand("compact-model", {
    description: "Compaction model: status (default), prepare or settings",
    getArgumentCompletions: (prefix) => {
      const items = SUBCOMMANDS.filter(({ value }) => value.startsWith(prefix.trim()));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const command = args.trim() || "status";
      if (command === "prepare") return prepareNow(ctx);
      if (command === "settings") {
        const { openMinificationSettings } = await import("../shared/minification-settings.js");
        return openMinificationSettings(pi, ctx, "compaction");
      }
      if (command !== "status") {
        ctx.ui.notify(`Unknown option "${command}". Use /compact-model status, prepare or settings.`, "warning");
        return;
      }
      const problems: string[] = [];
      const overrides = Object.keys(readOverrides()).length > 0 ? `active (${overridesPath()})` : "none";
      const loaded = loadConfig(ctx, (message) => problems.push(message));
      if (!loaded) {
        ctx.ui.notify(["Compaction uses the session model (custom model is off or not set).", `Your overrides: ${overrides}`, ...problems].join("\n"), problems.length ? "warning" : "info");
        return;
      }
      const { config } = loaded;
      const prompt = loadPrompt(config, (message) => problems.push(message));
      const preset = findPromptPreset(config.promptPreset);
      const promptName = preset ? `${preset.label} (preset)` : config.promptFile ?? "custom";
      const checks = await Promise.all(config.models.map(async (entry) => {
        const reference = parseModelReference(entry.model);
        const model = reference && ctx.modelRegistry.find(reference.provider, reference.modelId);
        if (!model) return { ok: false, text: `${entry.model} · not available` };
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        const ready = auth.ok ? "ready" : `auth failed: ${"error" in auth ? auth.error : "unknown error"}`;
        return { ok: auth.ok, text: `${entry.model} (${model.name || model.id}) · ${ready}` };
      }));
      const background = config.backgroundThresholdPercent === undefined
        ? "off"
        : `from ${config.backgroundThresholdPercent}% · ${state.kind} · ${counts.applied} applied, ${counts.unused} unused`;
      const lines = [
        ...checks.map((check, i) => `${i === 0 ? "Compaction model" : "Then"}: ${check.text}`),
        `Background summary: ${background}`,
        `Compact at: ${config.hardThresholdPercent === undefined ? "Pi's threshold" : `${config.hardThresholdPercent}%`} · reasons: ${config.reasons.join(", ")}`,
        `Compact on exit: ${config.compactOnExitMinTokens === undefined ? "off" : `from ${config.compactOnExitMinTokens.toLocaleString("en-US")} tokens`}`,
        `Prompt: ${prompt ? promptName : "Pi's"}`,
        `Your overrides: ${overrides}`,
        ...(lastError ? [`Last error: ${lastError}`] : []),
        ...problems,
      ];
      ctx.ui.notify(lines.join("\n"), checks.every((check) => check.ok) && !problems.length ? "info" : "warning");
    },
  });
}

const SUBCOMMANDS = [
  { value: "status", label: "status", description: "Models, thresholds and background summary" },
  { value: "prepare", label: "prepare", description: "Write the background summary now" },
  { value: "settings", label: "settings", description: "Open the settings" },
];

const sessionModelName = (ctx: ExtensionContext) => (ctx.model ? ctx.model.name || ctx.model.id : undefined);

function startExitCompaction(sessionFile: string, ctx: ExtensionContext): void {
  const piCli = process.argv[1];
  if (!piCli) return;
  const log = join(getAgentDir(), "compaction-model", "exit.log");
  try {
    const child = spawn(process.execPath, [EXIT_RUNNER, piCli, sessionFile, ctx.cwd, log], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch (error) {
    warn("could not start exit compaction", error);
  }
}

export {
  COMPACTION_REASONS,
  THINKING_LEVELS,
  parseModelReference,
  resolveConfig,
  resolveLayeredConfig,
  type CompactionModelConfig,
  type CompactionReason,
  type ModelEntry,
  type ThinkingLevel,
} from "./config.js";
export { ENTRY_TYPE, reportParts, reportRows, type CompactionReport } from "./report.js";
