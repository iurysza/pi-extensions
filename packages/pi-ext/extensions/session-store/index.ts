/**
 * session-store — search past agent sessions.
 *
 * Two backends, picked once at load:
 *   Pilot (Herdr Pilot's cross-harness index, schema v4, warm loopback daemon). Pi never opens
 *     or writes ~/.pi/agent/session-store.db; agent_end nudges the daemon to reindex this file.
 *   Legacy (no Pilot on this machine): the Pi-only SQLite FTS5 index in db.ts, kept intact.
 *
 * Features:
 *   /search            — Interactive search with preview
 *   search_sessions    — LLM tool: discover (query), read (session_id), browse (neither)
 */

import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown } from "@earendil-works/pi-tui";
import {
  indexSession,
  searchSessions,
  listIndexedSessions,
  getIndexedSessionsWithMtime,
  listSessionFiles,
  pruneMissingSessions,
  closeDb,
  getStats,
  isFtsAvailable,
} from "./db.js";
import { SearchOverlay, itemFromLegacy, itemsFromPilot, type OverlayItem, type PreviewBlock } from "./search-overlay.js";
import { callPilot, detectPilot, ensureWarmDaemonAsync, nudgeSync, type ReadResponse, type SearchResponse } from "./pilot-client.js";
import { PROMPT_SNIPPET, SearchSessionsParams, TOOL_DESCRIPTION, runSearchSessions, type SearchToolDeps } from "./search-tool.js";
import { SearchSessionsOutput } from "./structured.js";

let initialCatchUpDone = false;

/**
 * Pi awaits every session_start handler before the editor is ready, so the scan runs later.
 * A timer, not setImmediate: the rest of startup yields to the event loop, and the scan is synchronous.
 */
export const CATCH_UP_DELAY_MS = 2000;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}



/** Index the current session if needed */
function maybeIndexCurrent(ctx: ExtensionContext): void {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) return;

  let stat: { mtimeMs: number };
  try {
    stat = statSync(sessionFile);
  } catch {
    return;
  }

  const indexed = getIndexedSessionsWithMtime();
  const expectedEntries = ctx.sessionManager.getEntries().length;
  const dbRecord = indexed.get(sessionFile);

  if (
    dbRecord === undefined ||
    dbRecord.total_entries !== expectedEntries ||
    dbRecord.file_mtime !== stat.mtimeMs
  ) {
    try {
      indexSession(sessionFile);
    } catch (err) {
      console.error("[session-store] Failed to index current session:", err);
    }
  }
}

/** Catch-up scan: index all sessions not yet in DB */
async function catchUpScan(): Promise<string | undefined> {
  if (initialCatchUpDone) return;
  initialCatchUpDone = true;

  const files = listSessionFiles();
  if (files.length === 0) return;

  const indexed = getIndexedSessionsWithMtime();
  const existingPaths = new Set(files);
  let newCount = 0;
  let removedCount = 0;
  let errorCount = 0;

  try {
    removedCount = pruneMissingSessions(existingPaths);
  } catch (err) {
    errorCount++;
    console.error("[session-store] Failed to prune missing sessions:", err);
  }

  for (const file of files) {
    let stat: { size: number; mtimeMs: number };
    try {
      stat = statSync(file);
    } catch {
      continue;
    }

    const dbRecord = indexed.get(file);
    if (
      dbRecord !== undefined &&
      dbRecord.file_mtime !== null &&
      dbRecord.file_mtime === stat.mtimeMs &&
      dbRecord.total_entries !== undefined
    ) {
      continue;
    }

    try {
      indexSession(file);
      newCount++;
    } catch (err) {
      errorCount++;
      console.error(`[session-store] Failed to index ${file}:`, err);
    }
  }

  if (newCount > 0 || removedCount > 0 || errorCount > 0) {
    const stats = getStats();
    const removed = removedCount > 0 ? `, pruned ${removedCount}` : "";
    return `🔍 Indexed ${newCount} sessions${removed} (${stats.totalSessions} total, ${formatBytes(stats.dbSizeBytes)})`;
  }
}

/** Overlay search through Pilot: sessions across all harnesses, best match first. */
async function pilotOverlaySearch(query: string, currentFile: string | undefined): Promise<OverlayItem[]> {
  const res = await callPilot<SearchResponse>("search", {
    query,
    sort: "best",
    limit: 20,
    excludeSession: currentFile ? [currentFile] : undefined,
  });
  return res.kind === "ok" ? itemsFromPilot(res.data) : [];
}

/** Overlay preview through Pilot's bounded `read`: no multi-MB JSONL parse. */
async function pilotOverlayPreview(item: OverlayItem): Promise<PreviewBlock[]> {
  const params = item.matchedMsgIdx !== null && item.matchedMsgIdx !== undefined
    ? { session: item.key, around: item.matchedMsgIdx, window: 6, maxChars: 16000 }
    : { session: item.key, tail: 12, maxChars: 16000 };
  const res = await callPilot<ReadResponse>("read", params);
  if (res.kind !== "ok") return [];
  return res.data.messages.map((m) => ({ role: m.role, text: m.text, anchor: m.isAnchor === true }));
}

export default function (pi: ExtensionAPI) {
  let clearStatusTimer: ReturnType<typeof setTimeout> | undefined;
  let catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  // Detect once per load: a few stats and one small read, never a connect or spawn.
  const backend = detectPilot();
  const pilotAvailable = backend.kind === "pilot";
  let currentSessionFile: string | undefined;
  let currentSessionId: string | undefined;

  // ── /search — Interactive search ──
  pi.registerCommand("search", {
    description: pilotAvailable
      ? "Search past sessions across all harnesses (Herdr Pilot index)"
      : "Search across all indexed sessions via FTS5 + BM25",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      if (!pilotAvailable && !isFtsAvailable()) {
        ctx.ui.notify("FTS5 not available — cannot search", "error");
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify("session-store requires interactive mode", "error");
        return;
      }

      const action = await ctx.ui.custom<
        { type: "select"; path: string } | { type: "close" }
      >(
        (tui, theme, _kb, done) => {
          return new SearchOverlay({
            theme,
            getTermRows: () => tui.terminal?.rows ?? 40,
            getTermCols: () => tui.terminal?.columns ?? 120,
            requestRender: () => tui.requestRender(),
            onDone: done,
            onSearch: pilotAvailable
              ? (query) => pilotOverlaySearch(query, ctx.sessionManager.getSessionFile())
              : (query) => searchSessions(query, 20).map(itemFromLegacy),
            loadPreview: pilotAvailable ? pilotOverlayPreview : undefined,
          });
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "90%",
            minWidth: 80,
            maxHeight: "90%",
          },
        },
      );

      if (action.type === "select") {
        // Print the selected session path so user can reference it
        ctx.ui.notify(`Selected session: ${action.path}`, "info");
      }
    },
  });

  // ── search_sessions — LLM tool ──
  const toolDeps: SearchToolDeps = {
    backend: () => (pilotAvailable ? "pilot" : "legacy"),
    currentSession: () => ({ file: currentSessionFile, id: currentSessionId }),
    callPilot: (op, params, signal) => callPilot(op, params, { signal }),
    legacy: {
      search: (query, limit) => searchSessions(query, limit),
      list: (limit) => listIndexedSessions({ limit }),
      listFiles: listSessionFiles,
    },
  };

  pi.registerTool({
    name: "search_sessions",
    label: "Search Sessions",
    description: TOOL_DESCRIPTION,
    promptSnippet: PROMPT_SNIPPET,
    parameters: SearchSessionsParams,
    // codemode scripts get `structuredContent` (a plain object) instead of the text.
    outputSchema: SearchSessionsOutput,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // The tool context is authoritative; the session_start capture covers callers without one.
      try {
        const sm = ctx?.sessionManager;
        if (sm) {
          currentSessionFile = sm.getSessionFile?.();
          currentSessionId = sm.getSessionId?.();
        }
      } catch {
        // keep the captured values
      }
      const label = params.session_id ? `Reading ${params.session_id}` : params.query ? `Searching: "${params.query}"` : "Listing recent sessions";
      onUpdate?.({ content: [{ type: "text", text: label }], details: { status: "loading" } });
      const out = await runSearchSessions(params, toolDeps, signal);
      return { content: [{ type: "text" as const, text: out.text }], details: out.details, structuredContent: out.structured };
    },

    renderResult(result, _options, theme, _ctx) {
      const container = new Container();
      const firstContent = result.content[0];
      if (firstContent && firstContent.type === "text") {
        const text = firstContent.text;
        const mdTheme = getMarkdownTheme();
        const md = new Markdown(text, 0, 0, mdTheme, {
          color: (text: string) => theme.fg("toolOutput", text),
        });
        container.addChild(md);
      }
      return container;
    },
  });

  // ── session_start — catch-up scan ──
  pi.on("session_start", async (_event, ctx) => {
    try {
      currentSessionFile = ctx.sessionManager?.getSessionFile?.();
      currentSessionId = ctx.sessionManager?.getSessionId?.();
    } catch {
      // older hosts or test contexts without a session manager
    }
    // Pilot owns indexing: never open or scan session-store.db. Warm its daemon in the background.
    if (pilotAvailable) {
      if (ctx.hasUI) ensureWarmDaemonAsync();
      return;
    }
    // Headless runs (--print, scheduled jobs) skip the catch-up scan; the next interactive start indexes their sessions.
    if (!ctx.hasUI) return;

    if (catchUpTimer !== undefined) clearTimeout(catchUpTimer);
    catchUpTimer = setTimeout(async () => {
      catchUpTimer = undefined;
      try {
        const status = await catchUpScan();
        if (!status || !ctx.hasUI) return;

        ctx.ui.setStatus("session-store", status);
        clearStatusTimer = setTimeout(() => {
          clearStatusTimer = undefined;
          ctx.ui.setStatus("session-store", undefined);
        }, 5000);
      } catch (err) {
        console.error("[session-store] Catch-up scan failed:", err);
      }
    }, CATCH_UP_DELAY_MS);
    // Never keep a finished process alive just to scan.
    catchUpTimer.unref?.();
  });

  // ── agent_end — incremental index of current session ──
  pi.on("agent_end", async (_event, ctx) => {
    if (pilotAvailable) {
      // Fire and forget: the daemon reindexes just this file so the turn is searchable now.
      const file = ctx.sessionManager?.getSessionFile?.();
      if (file) void nudgeSync(file);
      return;
    }
    try {
      maybeIndexCurrent(ctx);
    } catch (err) {
      console.error("[session-store] Incremental index failed:", err);
    }
  });

  // ── session_shutdown — close DB ──
  pi.on("session_shutdown", async (_event, ctx) => {
    // A pending scan must never run against the closed DB or a stale context.
    if (catchUpTimer !== undefined) {
      clearTimeout(catchUpTimer);
      catchUpTimer = undefined;
    }
    if (clearStatusTimer !== undefined) {
      clearTimeout(clearStatusTimer);
      clearStatusTimer = undefined;
    }
    if (ctx.hasUI) {
      ctx.ui.setStatus("session-store", undefined);
    }
    // Pilot mode never opened the DB; closeDb() is a no-op then, but skip it to keep the path obvious.
    if (!pilotAvailable) closeDb();
    initialCatchUpDone = false;
  });
}
