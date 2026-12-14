/**
 * Read mode without Pilot: parse one Pi JSONL transcript into turns and cut the same window
 * the Pilot `read` op would, so formatReadResult() serves both backends.
 * Only used on machines without Pilot; it never touches session-store.db.
 */

import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { ReadMessage, ReadResponse } from "./pilot-client.js";

export interface Turn {
  role: "user" | "assistant";
  ts: number;
  text: string;
}

export interface WindowOptions {
  around?: number;
  window?: number;
  from?: number;
  limit?: number;
  tail?: number;
  head?: number;
  role?: "all" | "user" | "assistant";
  maxTurnChars?: number;
  maxChars?: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(n)));

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
}

export function parsePiTranscript(raw: string): { id: string; cwd: string; name: string; turns: Turn[] } {
  let id = "";
  let cwd = "";
  let name = "";
  const turns: Turn[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      id = entry.id ?? "";
      cwd = entry.cwd ?? "";
    } else if (entry.type === "session_info" && entry.name) {
      name = entry.name;
    } else if (entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant")) {
      const text = textOf(entry.message.content).trim();
      if (!text) continue;
      const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number(entry.timestamp) || 0;
      turns.push({ role: entry.message.role, ts: Number.isFinite(ts) ? ts : 0, text });
    }
  }
  return { id, cwd, name, turns };
}

/** Window selection with the contract's defaults and precedence: around > tail > head > from. */
export function windowTurns(turns: Turn[], opts: WindowOptions) {
  const total = turns.length;
  const window = clamp(opts.window ?? 3, 0, 20);
  const limit = clamp(opts.limit ?? 12, 1, 40);
  const maxTurnChars = Math.max(200, opts.maxTurnChars ?? 2000);
  const maxChars = Math.max(500, opts.maxChars ?? 12000);
  let start: number;
  let end: number; // inclusive
  let anchor: number | null = null;
  if (opts.around !== undefined && opts.around !== null) {
    anchor = clamp(opts.around, 0, Math.max(0, total - 1));
    start = Math.max(0, anchor - window);
    end = Math.min(total - 1, anchor + window);
  } else if (opts.tail) {
    const n = clamp(opts.tail, 1, 40);
    start = Math.max(0, total - n);
    end = total - 1;
  } else if (opts.head) {
    start = 0;
    end = Math.min(total - 1, clamp(opts.head, 1, 40) - 1);
  } else {
    start = clamp(opts.from ?? 0, 0, Math.max(0, total));
    end = Math.min(total - 1, start + limit - 1);
  }

  const messages: ReadMessage[] = [];
  let totalChars = 0;
  let truncated = false;
  for (let i = start; i <= end; i++) {
    const t = turns[i];
    if (!t) continue;
    if (opts.role && opts.role !== "all" && t.role !== opts.role && i !== anchor) continue;
    const cap = i === anchor ? Math.max(4000, maxTurnChars) : maxTurnChars;
    const cut = t.text.length > cap;
    const text = cut ? `${t.text.slice(0, cap)}…` : t.text;
    if (messages.length > 0 && totalChars + text.length > maxChars) {
      truncated = true;
      end = i - 1;
      break;
    }
    totalChars += text.length;
    messages.push({ msgIdx: i, role: t.role, ts: t.ts, text, truncated: cut, originalChars: t.text.length, ...(i === anchor ? { isAnchor: true } : {}) });
  }
  return {
    totalMessages: total,
    range: { startIdx: start, endIdx: Math.max(start, end) },
    hasBefore: start > 0,
    hasAfter: end < total - 1,
    prevFrom: start > 0 ? Math.max(0, start - limit) : null,
    nextFrom: end < total - 1 ? end + 1 : null,
    truncated,
    totalChars,
    messages,
  };
}

export function readPiSessionFile(path: string, opts: WindowOptions): ReadResponse {
  const raw = readFileSync(path, "utf8");
  const parsed = parsePiTranscript(raw);
  const stat = statSync(path);
  const cwd = parsed.cwd;
  return {
    ok: true,
    session: {
      key: path,
      id: parsed.id || basename(path, ".jsonl"),
      agent: "pi",
      title: parsed.name || parsed.turns.find((t) => t.role === "user")?.text.split("\n")[0]?.slice(0, 120) || "(untitled)",
      cwd,
      project: cwd ? cwd.split("/").filter(Boolean).pop() ?? "" : "",
      branch: "",
      model: "",
      file: path,
      updatedAt: stat.mtimeMs,
      messageCount: parsed.turns.length,
      isSubagent: false,
      parentKey: null,
      resumeArgv: ["pi", "--session", path],
    },
    ...windowTurns(parsed.turns, opts),
  };
}
