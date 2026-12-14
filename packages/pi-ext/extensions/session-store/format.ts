/**
 * Token-efficient text for the search_sessions tool. Pure functions: data in, string out.
 *
 * Every formatter takes a character budget and stops adding whole hits or turns once the
 * next one would cross it, so the model never sees a half-cut record.
 */

import type { ListResponse, MessageHit, ReadResponse, SearchResponse, SessionSummary } from "./pilot-client.js";

export const DEFAULT_SEARCH_MAX_CHARS = 6000;
export const DEFAULT_READ_MAX_CHARS = 12000;
export const SNIPPET_CHARS = 240;

export const SYNTAX_TIPS =
  'Tips: use fewer words, an "exact phrase", OR between alternatives, or inline filters ' +
  "agent:pi project:<name> days:7 branch:<name>. Omit query to browse recent sessions.";

export function relativeAge(ms: number, now: number = Date.now()): string {
  if (!ms) return "?";
  const diff = Math.max(0, now - ms);
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 60) return `${Math.floor(days / 30)}mo ago`;
  if (days >= 1) return `${days}d ago`;
  if (hours >= 1) return `${hours}h ago`;
  if (minutes >= 1) return `${minutes}m ago`;
  return "just now";
}

/** «match» -> **match**, collapse whitespace, cap length. */
export function cleanSnippet(snippet: string | undefined, max: number = SNIPPET_CHARS): string {
  if (!snippet) return "";
  const flat = snippet.replace(/\s+/g, " ").trim();
  const capped = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  // A cap can split a marker pair; drop a dangling opener so markdown stays balanced.
  const opens = (capped.match(/«/g) ?? []).length;
  const closes = (capped.match(/»/g) ?? []).length;
  const balanced = opens > closes ? capped.replace(/«(?!.*«)/, "") : capped;
  return balanced.replace(/«/g, "**").replace(/»/g, "**");
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function sessionTag(s: { agent: string; project: string; branch: string }): string {
  return [s.agent, s.project || "?", s.branch].filter(Boolean).join(" · ");
}

export interface Hit {
  key: string;
  id: string;
  agent: string;
  cwd: string;
  file?: string;
  parentKey: string | null;
  tags?: Record<string, string[]>;
  project: string;
  branch: string;
  when: number;
  title: string;
  msgIdx: number | null;
  role: string | null;
  snippet: string;
  matchCount?: number;
  subagent: boolean;
}

/** Display order of search hits; shared by the text formatter and the codemode payload. */
export function hitsFromSearch(res: SearchResponse): Hit[] {
  // Grouped responses carry message hits; prefer them, one per session, then sessions without one.
  const hits: Hit[] = [];
  const seen = new Set<string>();
  const byKey = new Map(res.sessions.map((s) => [s.key, s] as const));
  for (const m of res.messages ?? []) {
    if (seen.has(m.sessionKey)) continue;
    seen.add(m.sessionKey);
    hits.push(hitFromMessage(m, byKey.get(m.sessionKey)));
  }
  for (const s of res.sessions) {
    if (seen.has(s.key)) continue;
    seen.add(s.key);
    hits.push(hitFromSession(s));
  }
  // Keep the daemon's order for sessions: re-sort by their position in `sessions` when present.
  const order = new Map(res.sessions.map((s, i) => [s.key, i] as const));
  return hits.sort((a, b) => (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9));
}

function hitFromSession(s: SessionSummary): Hit {
  return {
    key: s.key,
    id: s.id,
    agent: s.agent,
    cwd: s.cwd,
    file: s.file,
    parentKey: s.parentKey ?? null,
    tags: s.tags,
    project: s.project,
    branch: s.branch,
    when: s.updatedAt,
    title: s.title,
    msgIdx: s.matchedMsgIdx ?? null,
    role: s.matchedRole ?? null,
    snippet: s.snippet ?? s.titleSnippet ?? "",
    matchCount: s.matchCount,
    subagent: s.isSubagent,
  };
}

function hitFromMessage(m: MessageHit, s: SessionSummary | undefined): Hit {
  return {
    key: m.sessionKey,
    id: m.sessionId,
    agent: m.agent,
    cwd: m.cwd,
    file: m.file ?? s?.file,
    parentKey: m.parentKey ?? null,
    tags: m.tags ?? s?.tags,
    project: m.project,
    branch: m.branch,
    when: m.ts || s?.updatedAt || 0,
    title: m.sessionTitle,
    msgIdx: m.msgIdx,
    role: m.role,
    snippet: m.snippet,
    matchCount: s?.matchCount,
    subagent: m.isSubagent,
  };
}

function hitBlock(i: number, h: Hit, now: number): string {
  const head = [
    `[${i}] ${sessionTag(h)}`,
    relativeAge(h.when, now),
    `key=${h.key}`,
    h.msgIdx !== null && h.msgIdx !== undefined ? `msg#${h.msgIdx}${h.role ? ` (${h.role})` : ""}` : null,
    h.matchCount && h.matchCount > 1 ? `${h.matchCount} matches` : null,
    h.subagent ? "subagent" : null,
  ].filter(Boolean).join(" · ");
  const lines = [head, `    Title: ${oneLine(h.title || "(untitled)", 120)}`];
  const snippet = cleanSnippet(h.snippet);
  if (snippet) lines.push(`    > ${snippet}`);
  return lines.join("\n");
}

function statusNotes(res: { relaxedFrom?: string | null; hiddenExcluded?: number; indexing?: boolean; truncated?: boolean }, extraTruncated: boolean): string[] {
  const notes: string[] = [];
  if (res.relaxedFrom === "and") notes.push("Note: Relaxed from AND to OR (0 exact AND hits).");
  if ((res.hiddenExcluded ?? 0) > 0) {
    notes.push(`Note: Hid ${res.hiddenExcluded} hit(s) from the current session (pass include_current=true to show).`);
  }
  if (res.indexing) notes.push("Note: Index backfill in progress; an empty result is not proof no history exists.");
  if (res.truncated || extraTruncated) notes.push("Note: Output truncated to the character budget; raise max_chars or narrow the query.");
  return notes;
}

/** Add blocks while they fit. Returns the text and whether anything was dropped. */
function fitBlocks(header: string, blocks: string[], footer: string[], maxChars: number): { text: string; dropped: number } {
  const fixed = header.length + footer.reduce((n, l) => n + l.length + 1, 0) + 2;
  let used = fixed;
  const kept: string[] = [];
  for (const block of blocks) {
    if (kept.length > 0 && used + block.length + 1 > maxChars) break;
    kept.push(block);
    used += block.length + 1;
  }
  return { text: [header, ...kept, ...footer].join("\n"), dropped: blocks.length - kept.length };
}

export function formatSearchResult(res: SearchResponse, opts: { maxChars?: number; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const maxChars = opts.maxChars ?? DEFAULT_SEARCH_MAX_CHARS;
  const hits = hitsFromSearch(res);
  const ms = typeof res.ms === "number" ? ` · ${Math.round(res.ms)}ms` : "";
  const header = `${hits.length} hit${hits.length === 1 ? "" : "s"} for "${res.query}" (${res.sort} · ${res.matchMode}${ms})`;

  if (hits.length === 0) {
    return [header, ...statusNotes(res, false), SYNTAX_TIPS].join("\n");
  }
  const blocks = hits.map((h, i) => hitBlock(i + 1, h, now));
  const first = hits.find((h) => h.msgIdx !== null && h.msgIdx !== undefined) ?? hits[0];
  const drill = first.msgIdx !== null && first.msgIdx !== undefined
    ? `Drill down: search_sessions(session_id="${first.key}", around_message=${first.msgIdx}, window=3)`
    : `Drill down: search_sessions(session_id="${first.key}", tail=6)`;
  const fitted = fitBlocks(header, blocks, [], maxChars - 400);
  const notes = statusNotes(res, fitted.dropped > 0);
  return [fitted.text, ...notes, drill].join("\n");
}

export function formatBrowseResult(res: ListResponse, opts: { maxChars?: number; now?: number; hiddenExcluded?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const maxChars = opts.maxChars ?? DEFAULT_SEARCH_MAX_CHARS;
  const total = typeof res.total === "number" ? ` of ${res.total}` : "";
  const header = `${res.sessions.length} recent session${res.sessions.length === 1 ? "" : "s"}${total}`;
  if (res.sessions.length === 0) {
    return [header, ...statusNotes({ indexing: res.indexing, hiddenExcluded: opts.hiddenExcluded }, false), "No sessions match these filters."].join("\n");
  }
  const blocks = res.sessions.map((s, i) => {
    const head = [`[${i + 1}] ${sessionTag(s)}`, relativeAge(s.updatedAt, now), `${s.messageCount} msgs`, `key=${s.key}`, s.isSubagent ? "subagent" : null]
      .filter(Boolean).join(" · ");
    return `${head}\n    Title: ${oneLine(s.title || s.preview || "(untitled)", 120)}`;
  });
  const fitted = fitBlocks(header, blocks, [], maxChars - 300);
  const notes = statusNotes({ indexing: res.indexing, hiddenExcluded: opts.hiddenExcluded }, fitted.dropped > 0);
  return [fitted.text, ...notes, `Read: search_sessions(session_id="${res.sessions[0].key}", tail=6)`].join("\n");
}

export function formatReadResult(res: ReadResponse, opts: { maxChars?: number; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const maxChars = opts.maxChars ?? DEFAULT_READ_MAX_CHARS;
  const s = res.session;
  const span = res.messages.length > 0 ? `showing #${res.range.startIdx}–#${res.range.endIdx}` : "no turns in range";
  const header = `Session: ${oneLine(s.title || "(untitled)", 120)} (${sessionTag(s)} · ${res.totalMessages} turns · ${span})\nkey=${s.key}`;
  const blocks = res.messages.map((m) => {
    const tags = [`msg#${m.msgIdx}`, m.role, relativeAge(m.ts, now), m.isAnchor ? "MATCH" : null, m.truncated ? `cut from ${m.originalChars} chars` : null]
      .filter(Boolean).join(" · ");
    return `[${tags}]\n${m.text.trim()}\n`;
  });
  const more: string[] = [];
  if (res.hasBefore && res.prevFrom !== null && res.prevFrom !== undefined) more.push(`prev from=${res.prevFrom}`);
  if (res.hasAfter && res.nextFrom !== null && res.nextFrom !== undefined) more.push(`next from=${res.nextFrom}`);
  const footer = more.length > 0 ? [`More: ${more.join(" | ")}`] : [];
  const fitted = fitBlocks(header, blocks, footer, maxChars);
  if (res.truncated || fitted.dropped > 0) {
    return `${fitted.text}\nNote: Output truncated to the character budget; use from=/around_message with a smaller window.`;
  }
  return fitted.text;
}

// ── Legacy (db.ts) fallback ────────────────────────────────────────────────

export interface LegacyHit {
  path: string;
  cwd: string;
  name: string | null;
  lastActivityAt: number;
  messages: number;
  snippet: string;
}

export function formatLegacySearch(query: string, hits: LegacyHit[], opts: { maxChars?: number; now?: number; hiddenExcluded?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const header = `${hits.length} hit${hits.length === 1 ? "" : "s"} for "${query}" (pi-only local index)`;
  if (hits.length === 0) {
    return [header, ...statusNotes({ hiddenExcluded: opts.hiddenExcluded }, false), SYNTAX_TIPS].join("\n");
  }
  const blocks = hits.map((h, i) => {
    const project = h.cwd ? h.cwd.split("/").filter(Boolean).pop() ?? h.cwd : "?";
    const lines = [`[${i + 1}] pi · ${project} · ${relativeAge(h.lastActivityAt, now)} · ${h.messages} msgs · key=${h.path}`];
    if (h.name) lines.push(`    Title: ${oneLine(h.name, 120)}`);
    const snippet = oneLine(h.snippet, SNIPPET_CHARS);
    if (snippet) lines.push(`    > ${snippet}`);
    return lines.join("\n");
  });
  const fitted = fitBlocks(header, blocks, [], (opts.maxChars ?? DEFAULT_SEARCH_MAX_CHARS) - 300);
  const notes = statusNotes({ hiddenExcluded: opts.hiddenExcluded }, fitted.dropped > 0);
  return [fitted.text, ...notes, `Read: search_sessions(session_id="${hits[0].path}", tail=6)`].join("\n");
}
