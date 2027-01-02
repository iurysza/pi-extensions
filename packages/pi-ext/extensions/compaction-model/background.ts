/**
 * State of the background summary, as pure functions. main.ts owns the timers,
 * the model call and the UI.
 *
 *   idle -> preparing -> ready -> idle (applied or dropped)
 *              \-> cooldown -> preparing (after 5% more context)
 */
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, estimateTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { overThreshold } from "./policy.js";
import type { Attempt } from "./run-models.js";

/** How much the context must grow after a total failure, in percent of the window. */
export const COOLDOWN_PERCENT = 5;

/** What the summary was built from. Compared with the live branch before use. */
export interface Job {
  /** Last entry of the copied branch. */
  tipId: string;
  /** Latest compaction when the job started. */
  compactionId?: string;
  firstKeptEntryId: string;
  startedAt: number;
  startedTokens: number;
}

export type State<Result> =
  | { kind: "idle" }
  | { kind: "preparing"; job: Job }
  | { kind: "ready"; job: Job; result: Result; readyAt: number }
  | { kind: "cooldown"; failedAtTokens: number; error: string; attempts: Attempt[] };

export type Usage = { tokens: number | null; contextWindow: number } | undefined;

export function shouldPrepare(state: State<unknown>, usage: Usage, percent: number | undefined): boolean {
  if (!overThreshold(usage, percent)) return false;
  if (state.kind === "idle") return true;
  if (state.kind !== "cooldown") return false;
  return usage.tokens >= state.failedAtTokens + (usage.contextWindow * COOLDOWN_PERCENT) / 100;
}

/** Apply a job's outcome. A job that was dropped or replaced changes nothing. */
export function settle<Result>(
  state: State<Result>,
  job: Job,
  outcome: { kind: "done"; result: Result } | { kind: "failed"; error: string; attempts: Attempt[] },
  now: number,
): State<Result> {
  if (state.kind !== "preparing" || state.job !== job) return state;
  if (outcome.kind === "done") return { kind: "ready", job, result: outcome.result, readyAt: now };
  return { kind: "cooldown", failedAtTokens: job.startedTokens, error: outcome.error, attempts: outcome.attempts };
}

export function latestCompaction(branch: readonly SessionEntry[]) {
  return [...branch].reverse().find((entry) => entry.type === "compaction");
}

/** Why the summary no longer describes this branch, or undefined when it still does. */
export function staleReason(job: Job, branch: readonly SessionEntry[]): string | undefined {
  const tip = branch.findIndex((entry) => entry.id === job.tipId);
  if (tip < 0) return "the branch changed";
  if (latestCompaction(branch)?.id !== job.compactionId) return "the session was compacted";
  const cut = branch.findIndex((entry) => entry.id === job.firstKeptEntryId);
  if (cut < 0) return "the first kept turn is gone";
  const summarised = new Set(branch.slice(0, cut).map((entry) => entry.id));
  const edited = branch.slice(tip + 1).some((entry) => entry.type === "context_edit" && summarised.has(entry.targetId));
  return edited ? "a summarised turn was edited" : undefined;
}

/** Tokens the model still sees besides the summary: the system prompt and every turn from the cut on. */
export function keptTokens(branch: SessionEntry[], firstKeptEntryId: string): { turns: number; system: number } {
  const projection = buildSessionProjection(branch);
  const cut = projection.entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
  const turns = projection.entries.slice(Math.max(0, cut))
    .flatMap((entry) => entry.messages)
    .reduce((sum, message) => (message.role === "system" ? sum : sum + estimateTokens(message)), 0);
  const system = getCurrentSystemMessage(projection.messages);
  return { turns, system: system ? estimateTokens(system) : 0 };
}

/** Highest kept-turn token count allowed when reusing a prepared summary.
 *  Prevents applying an hours-old summary on a large context window (e.g. 1M)
 *  that would leave hundreds of thousands of tokens uncompacted. */
export function maxPreparedKeptTokens(keepRecentTokens: number): number {
  return Math.max(keepRecentTokens * 3, 40_000);
}

/** Why a prepared summary has drifted too far behind the live branch, or undefined when still fresh enough. */
export function driftReason(
  keptTurnTokens: number,
  keepRecentTokens: number,
  options?: { manual?: boolean; freshKeptTokens?: number },
): string | undefined {
  const cap = maxPreparedKeptTokens(keepRecentTokens);
  if (keptTurnTokens > cap) return "too many turns added since summary was prepared";
  if (options?.manual) {
    const fresh = options.freshKeptTokens ?? 0;
    const manualCap = Math.min(cap, Math.max(fresh * 2, keepRecentTokens * 2, 4_000));
    if (keptTurnTokens > manualCap) return "too many turns added since summary was prepared";
  }
  return undefined;
}

/** Highest context size after compaction that does not trigger the next one at once. */
export function contextLimit(contextWindow: number, hardPercent: number | undefined, compaction: { enabled: boolean; reserveTokens: number }): number {
  const hard = hardPercent === undefined ? contextWindow : (contextWindow * hardPercent) / 100;
  return compaction.enabled ? Math.min(hard, contextWindow - compaction.reserveTokens) : hard;
}
