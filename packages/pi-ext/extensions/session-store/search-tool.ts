/**
 * search_sessions: one polymorphic tool (spec B2).
 *   query       -> discover: ranked compact hits with key + msg#
 *   session_id  -> read: bounded turn window around a hit
 *   neither     -> browse: recent sessions with the same filters
 *
 * Pilot backend when installed; otherwise the legacy Pi-only db.ts index, which still
 * supports query, limit, basic filters and reading a Pi transcript by path.
 */

import { existsSync } from "node:fs";
import { basename } from "node:path";
import { Type } from "typebox";
import {
  callPilot,
  type ListResponse,
  type PilotCall,
  type PilotParams,
  type ReadResponse,
  type SearchResponse,
} from "./pilot-client.js";
import {
  DEFAULT_READ_MAX_CHARS,
  DEFAULT_SEARCH_MAX_CHARS,
  formatBrowseResult,
  formatLegacySearch,
  formatReadResult,
  formatSearchResult,
  type LegacyHit,
} from "./format.js";
import { readPiSessionFile } from "./legacy-read.js";
import {
  structuredBrowse,
  structuredError,
  structuredLegacy,
  structuredRead,
  structuredSearch,
  type SearchSessionsStructured,
} from "./structured.js";
import type { SearchResult, SessionRecord } from "./db.js";

const AGENTS = ["all", "pi", "claude", "codex", "cursor", "agy", "opencode"] as const;

export const SearchSessionsParams = Type.Object({
  query: Type.Optional(Type.String({
    description:
      "Keywords, exact \"phrases\", or inline filters (agent:pi project:foo days:7 branch:main). " +
      "Omit both query and session_id to list recent sessions.",
  })),
  agent: Type.Optional(Type.Union(AGENTS.map((a) => Type.Literal(a)), { description: "Filter by harness (default: all)." })),
  project: Type.Optional(Type.String({ description: "Filter by project folder name (e.g. 'pilot', 'agents2')." })),
  cwd: Type.Optional(Type.String({ description: "Exact working directory filter." })),
  days: Type.Optional(Type.Number({ description: "Only sessions updated in the last N days." })),
  branch: Type.Optional(Type.String({ description: "Filter by git branch." })),
  role: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("user"), Type.Literal("assistant")], {
    description: "Filter message role (default: all = user+assistant).",
  })),
  sort: Type.Optional(Type.Union([Type.Literal("best"), Type.Literal("newest")], {
    description: "Sort order (default: best for queries, newest for browse).",
  })),
  limit: Type.Optional(Type.Number({ default: 5, description: "Max hits to return (default 5, max 20)." })),
  include_current: Type.Optional(Type.Boolean({ default: false, description: "Include current active session (default false)." })),
  exclude_session_ids: Type.Optional(Type.Array(Type.String(), { description: "Session keys/ids to skip (max 20)." })),
  session_id: Type.Optional(Type.String({
    description: "Session key, id, or path from a prior search hit. Switches tool to bounded turn-reading mode.",
  })),
  around_message: Type.Optional(Type.Number({ description: "Message index (msgIdx) to center the read window around." })),
  window: Type.Optional(Type.Number({ default: 3, description: "Turns before and after around_message (default 3, max 15)." })),
  from: Type.Optional(Type.Number({ description: "Start msgIdx for cursor pagination." })),
  tail: Type.Optional(Type.Number({ description: "Read the last N turns of the session." })),
  max_chars: Type.Optional(Type.Number({ description: "Total character budget (default 6000 for search, 12000 for read)." })),
});

export interface SearchSessionsInput {
  query?: string;
  agent?: (typeof AGENTS)[number];
  project?: string;
  cwd?: string;
  days?: number;
  branch?: string;
  role?: "all" | "user" | "assistant";
  sort?: "best" | "newest";
  limit?: number;
  include_current?: boolean;
  exclude_session_ids?: string[];
  session_id?: string;
  around_message?: number;
  window?: number;
  from?: number;
  tail?: number;
  max_chars?: number;
}

export const TOOL_DESCRIPTION =
  "Search past agent sessions across all harnesses (pi, claude, codex, cursor, agy, opencode). " +
  "Three modes: pass `query` to get compact ranked hits with `session_key` and `msg_idx`; pass `session_id` " +
  "(plus `around_message`, `window`, `from` or `tail`) to read a bounded window of turns from one session; " +
  "pass neither to list recent sessions. Filters: agent, project, cwd, days, branch, role. The current session " +
  "is hidden unless include_current=true. Never read raw JSONL session files directly; pass `session_id` and " +
  "`around_message` to read bounded conversation context.";

export const PROMPT_SNIPPET = "search_sessions: search past sessions across all harnesses and read bounded turn windows";

/** Everything the tool needs from the outside world; injectable for tests. */
export interface SearchToolDeps {
  backend: () => "pilot" | "legacy";
  currentSession: () => { file?: string; id?: string };
  callPilot: <T>(op: "search" | "list" | "read", params: PilotParams, signal?: AbortSignal) => Promise<PilotCall<T>>;
  legacy: {
    search: (query: string, limit: number) => SearchResult[];
    list: (limit: number) => SessionRecord[];
    listFiles: () => string[];
  };
  now?: () => number;
}

export interface ToolOutput {
  /** Compact text for the model (direct calls). */
  text: string;
  details: Record<string, unknown>;
  /** `structuredContent` for codemode scripts; matches SearchSessionsOutput. */
  structured: SearchSessionsStructured;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(n)));

export type Mode = "read" | "search" | "browse";

export function modeOf(p: SearchSessionsInput): Mode {
  if (p.session_id && p.session_id.trim()) return "read";
  if (p.query && p.query.trim()) return "search";
  return "browse";
}

function exclusions(p: SearchSessionsInput, current: { file?: string; id?: string }): string[] {
  const out = (p.exclude_session_ids ?? []).filter(Boolean).slice(0, 20);
  if (!p.include_current) {
    if (current.file) out.push(current.file, `pi:${current.file}`);
    if (current.id) out.push(current.id);
  }
  return [...new Set(out)];
}

function filterParams(p: SearchSessionsInput): PilotParams {
  return {
    agent: p.agent && p.agent !== "all" ? p.agent : undefined,
    project: p.project?.trim() || undefined,
    cwd: p.cwd?.trim() || undefined,
    days: typeof p.days === "number" && p.days > 0 ? p.days : undefined,
    branch: p.branch?.trim() || undefined,
  };
}

function isExcluded(keys: Array<string | undefined>, excluded: Set<string>): boolean {
  return keys.some((k) => k !== undefined && k !== "" && excluded.has(k));
}

function errorOutput(mode: Mode, error: string, code?: string): ToolOutput {
  return { text: `search_sessions ${mode} failed: ${error}`, details: { mode, error: true, code }, structured: structuredError(mode, error, { code }) };
}

function notFoundOutput(mode: Mode, text: string, details: Record<string, unknown>): ToolOutput {
  return { text, details, structured: structuredError(mode, text, { code: "NOT_FOUND", notFound: true }) };
}

export async function runSearchSessions(p: SearchSessionsInput, deps: SearchToolDeps, signal?: AbortSignal): Promise<ToolOutput> {
  const mode = modeOf(p);
  const now = deps.now?.() ?? Date.now();
  const current = deps.currentSession();
  const limit = clamp(p.limit ?? 5, 1, 20);
  const backend = deps.backend();

  if (mode === "read") {
    const maxChars = clamp(p.max_chars ?? DEFAULT_READ_MAX_CHARS, 500, 40000);
    const readParams = {
      session: p.session_id!.trim(),
      around: p.around_message,
      window: p.window !== undefined ? clamp(p.window, 0, 15) : undefined,
      from: p.from,
      tail: p.tail !== undefined ? clamp(p.tail, 1, 40) : undefined,
      role: p.role && p.role !== "all" ? p.role : undefined,
      maxChars,
    };
    if (backend === "pilot") {
      const res = await deps.callPilot<ReadResponse>("read", readParams, signal);
      if (res.kind === "ok") return { text: formatReadResult(res.data, { maxChars, now }), details: { mode, backend, via: res.via, key: res.data.session.key, range: res.data.range }, structured: structuredRead(res.data, backend) };
      if (res.kind === "unavailable") return errorOutput(mode, "Pilot index became unavailable; restart Pi to use the local index.");
      if (res.kind === "error") {
        if (res.code === "NOT_FOUND") return notFoundOutput(mode, `No session found for session_id="${readParams.session}". Use a key from a search hit.`, { mode, backend, notFound: true });
        return errorOutput(mode, res.error, res.code);
      }
    }
    const path = resolveLegacyPath(readParams.session, deps.legacy.listFiles);
    if (!path) return notFoundOutput(mode, `No Pi session file found for session_id="${readParams.session}". Pass the key/path from a search hit.`, { mode, backend: "legacy", notFound: true });
    try {
      const data = readPiSessionFile(path, { ...readParams, role: readParams.role as any });
      return { text: formatReadResult(data, { maxChars, now }), details: { mode, backend: "legacy", key: path, range: data.range }, structured: structuredRead(data, "legacy") };
    } catch (err) {
      return errorOutput(mode, err instanceof Error ? err.message : String(err));
    }
  }

  const maxChars = clamp(p.max_chars ?? DEFAULT_SEARCH_MAX_CHARS, 500, 40000);
  const excluded = exclusions(p, current);
  const excludedSet = new Set(excluded);

  if (backend === "pilot") {
    if (mode === "search") {
      const res = await deps.callPilot<SearchResponse>("search", {
        query: p.query!.trim(),
        sort: p.sort ?? "best",
        role: p.role && p.role !== "all" ? p.role : undefined,
        limit,
        ...filterParams(p),
        excludeSession: excluded,
        maxChars,
      }, signal);
      if (res.kind === "ok") {
        const data = { ...res.data, hiddenExcluded: res.data.hiddenExcluded ?? 0, sessions: res.data.sessions ?? [] };
        // Belt and braces: never show the current session even if the indexer ignored excludeSession.
        const visible = data.sessions.filter((s) => !isExcluded([s.key, s.id, s.file], excludedSet));
        const hidden = data.sessions.length - visible.length;
        const messages = (data.messages ?? []).filter((m) => !isExcluded([m.sessionKey, m.sessionId, m.file], excludedSet));
        const final = { ...data, sessions: visible.slice(0, limit), messages, hiddenExcluded: data.hiddenExcluded + hidden };
        return {
          text: formatSearchResult(final, { maxChars, now }),
          details: { mode, backend, via: res.via, query: p.query, hits: final.sessions.length, matchMode: final.matchMode, hiddenExcluded: final.hiddenExcluded, indexing: final.indexing },
          structured: structuredSearch(final, backend),
        };
      }
      if (res.kind === "error") return errorOutput(mode, res.error, res.code);
      return errorOutput(mode, "Pilot index became unavailable; restart Pi to use the local index.");
    } else {
      // `list` has no excludeSession: ask for one extra and drop the current session here.
      const res = await deps.callPilot<ListResponse>("list", { ...filterParams(p), limit: limit + 1 }, signal);
      if (res.kind === "ok") {
        const sessions = res.data.sessions ?? [];
        const visible = sessions.filter((s) => !isExcluded([s.key, s.id, s.file], excludedSet));
        const hidden = sessions.length - visible.length;
        const page = { ...res.data, sessions: visible.slice(0, limit) };
        return {
          text: formatBrowseResult(page, { maxChars, now, hiddenExcluded: hidden }),
          details: { mode, backend, via: res.via, hits: Math.min(limit, visible.length), hiddenExcluded: hidden },
          structured: structuredBrowse(page, hidden),
        };
      }
      if (res.kind === "error") return errorOutput(mode, res.error, res.code);
      return errorOutput(mode, "Pilot index became unavailable; restart Pi to use the local index.");
    }
  }

  // ── Legacy: Pi-only db.ts index ──
  const agentFiltered = p.agent && p.agent !== "all" && p.agent !== "pi";
  const keep = (r: SessionRecord) => {
    if (agentFiltered) return false;
    if (p.cwd && r.cwd !== p.cwd) return false;
    if (p.project && (r.cwd.split("/").filter(Boolean).pop() ?? "").toLowerCase() !== p.project.toLowerCase()) return false;
    if (typeof p.days === "number" && p.days > 0 && r.last_activity_at < now - p.days * 86_400_000) return false;
    return true;
  };
  const records = mode === "search"
    ? deps.legacy.search(p.query!.trim(), Math.min(200, limit * 10)).map((r) => r.record)
    : deps.legacy.list(Math.min(500, limit * 10));
  let hidden = 0;
  const hits: LegacyHit[] = [];
  for (const r of records) {
    if (!keep(r)) continue;
    if (isExcluded([r.path, `pi:${r.path}`, r.id], excludedSet)) {
      hidden++;
      continue;
    }
    if (hits.length >= limit) continue;
    hits.push({
      path: r.path,
      cwd: r.cwd,
      name: r.name,
      lastActivityAt: r.last_activity_at,
      messages: r.user_message_count + r.assistant_message_count,
      snippet: mode === "search" ? legacySnippet(r.search_text, p.query!) : r.search_text.split("\n")[0] ?? "",
    });
  }
  const label = mode === "search" ? p.query!.trim() : "(recent)";
  return {
    text: formatLegacySearch(label, hits, { maxChars, now, hiddenExcluded: hidden }),
    details: { mode, backend: "legacy", query: p.query, hits: hits.length, hiddenExcluded: hidden },
    structured: structuredLegacy(mode, label, hits, hidden),
  };
}

/** Center a short excerpt on the first query term that appears in the text. */
export function legacySnippet(text: string, query: string): string {
  const terms = query.toLowerCase().split(/\s+/).map((t) => t.replace(/["*]/g, "")).filter((t) => t.length > 1 && !t.includes(":"));
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    at = lower.indexOf(term);
    if (at >= 0) break;
  }
  if (at < 0) return text.slice(0, 200);
  const start = Math.max(0, at - 80);
  return `${start > 0 ? "…" : ""}${text.slice(start, start + 220)}`;
}

/** Map a key, path or session id to a Pi transcript path on this machine. */
export function resolveLegacyPath(sessionId: string, listFiles: () => string[]): string | null {
  const raw = sessionId.startsWith("pi:") ? sessionId.slice(3) : sessionId;
  if (raw.endsWith(".jsonl") && existsSync(raw)) return raw;
  if (raw.includes(":")) return null; // another harness's key: only Pilot can read it
  const match = listFiles().find((file) => {
    const name = basename(file, ".jsonl");
    return name === raw || name.endsWith(`_${raw}`);
  });
  return match ?? null;
}

export function pilotCaller(env?: NodeJS.ProcessEnv): SearchToolDeps["callPilot"] {
  return (op, params, signal) => callPilot(op, params, { env, signal });
}
