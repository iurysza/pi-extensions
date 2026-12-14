/**
 * Search overlay — interactive FTS search across all indexed sessions.
 *
 * ╭── search input ────────────┬── preview ─────────────────────╮
 * │ ▸ session 1                │  session title                 │
 * │   session 2                │  metadata                      │
 * │   session 3                │  ────────────────────────────  │
 * │                            │   USER                         │
 * │                            │  message preview...            │
 * │                            │   AGENT                        │
 * │                            │  response preview...           │
 * ╰─────────────────────────────┴───────────────────────────────╯
 */

import type { Component, Focusable } from "@earendil-works/pi-tui";
import { Input, Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { SearchResult } from "./db.js";
import type { SearchResponse } from "./pilot-client.js";
import { readFileSync } from "node:fs";

export type SearchAction =
  | { type: "select"; path: string }
  | { type: "close" };

/** One row in the list, from either backend. */
export interface OverlayItem {
  /** Pilot session key, or the transcript path for legacy rows. */
  key: string;
  /** Transcript path when known (opencode has none). */
  path?: string;
  agent: string;
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
  messageCount: number;
  snippet?: string;
  matchedMsgIdx?: number | null;
}

export interface PreviewBlock {
  role: "user" | "assistant";
  text: string;
  anchor?: boolean;
}

interface SearchOverlayOptions {
  theme: Theme;
  getTermRows: () => number;
  getTermCols: () => number;
  requestRender: () => void;
  onDone: (action: SearchAction) => void;
  onSearch: (query: string) => OverlayItem[] | Promise<OverlayItem[]>;
  /** Defaults to parsing the Pi transcript at item.path. */
  loadPreview?: (item: OverlayItem) => PreviewBlock[] | Promise<PreviewBlock[]>;
}

export function itemFromLegacy(result: SearchResult): OverlayItem {
  const s = result.record;
  return {
    key: s.path,
    path: s.path,
    agent: "pi",
    title: s.name || s.search_text.split("\n")[0]?.trim() || "(unnamed)",
    cwd: s.cwd,
    project: projectName(s.cwd),
    updatedAt: s.last_activity_at,
    messageCount: s.user_message_count + s.assistant_message_count,
  };
}

export function itemsFromPilot(res: SearchResponse): OverlayItem[] {
  return res.sessions.map((s) => ({
    key: s.key,
    path: s.file,
    agent: s.agent,
    title: s.title || s.preview || "(unnamed)",
    cwd: s.cwd,
    project: s.project || projectName(s.cwd),
    updatedAt: s.updatedAt,
    messageCount: s.messageCount,
    snippet: s.snippet,
    matchedMsgIdx: s.matchedMsgIdx ?? null,
  }));
}

function padTo(s: string, w: number): string {
  const vis = visibleWidth(s);
  if (vis >= w) return truncateToWidth(s, w);
  return s + " ".repeat(w - vis);
}

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 30) return `${Math.floor(days / 30)}mo`;
  if (days > 0) return `${days}d`;
  if (hours > 0) return `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return "now";
}

function projectName(cwd: string): string {
  if (!cwd) return "???";
  const parts = cwd.split("/");
  return parts[parts.length - 1] || parts[parts.length - 2] || cwd;
}

// ── Preview cache ────────────────────────────────────────────────────────────

/** Legacy preview: parse the whole Pi transcript. Pilot mode uses the bounded `read` op instead. */
export function loadPreviewFromFile(path: string): PreviewBlock[] {

  const blocks: PreviewBlock[] = [];
  try {
    const raw = readFileSync(path, "utf-8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type !== "message" || !entry.message) continue;
        const msg = entry.message;
        if (msg.role !== "user" && msg.role !== "assistant") continue;
        const text = extractText(msg.content);
        if (text.trim()) {
          blocks.push({ role: msg.role, text: text.trim() });
        }
      } catch { /* skip */ }
    }
  } catch {
    return [];
  }

  // Keep last N messages for preview
  return blocks.length > 30 ? blocks.slice(blocks.length - 30) : blocks;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

// ── Constants ────────────────────────────────────────────────────────────────

const LEFT_HEADER_LINES = 3;

// ── Main component ───────────────────────────────────────────────────────────

export class SearchOverlay implements Component, Focusable {
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  private results: OverlayItem[] = [];
  private searchSeq = 0;
  private searching = false;
  private previewCache = new Map<string, PreviewBlock[] | "loading">();
  private loadPreview: (item: OverlayItem) => PreviewBlock[] | Promise<PreviewBlock[]>;
  private selectedIndex = 0;
  private scrollOffset = 0;
  private searchInput: Input;
  private theme: Theme;
  private mdTheme: any;
  private getTermRows: () => number;
  private getTermCols: () => number;
  private requestRender: () => void;
  private onDone: (action: SearchAction) => void;
  private onSearch: (query: string) => OverlayItem[] | Promise<OverlayItem[]>;

  constructor(opts: SearchOverlayOptions) {
    this.theme = opts.theme;
    this.mdTheme = getMarkdownTheme();
    this.getTermRows = opts.getTermRows;
    this.getTermCols = opts.getTermCols;
    this.requestRender = opts.requestRender;
    this.onDone = opts.onDone;
    this.onSearch = opts.onSearch;
    this.loadPreview = opts.loadPreview ?? ((item) => (item.path ? loadPreviewFromFile(item.path) : []));

    this.searchInput = new Input();
  }

  private doSearch(): void {
    const query = this.searchInput.getValue().trim();
    const seq = ++this.searchSeq;
    this.selectedIndex = 0;
    this.scrollOffset = 0;
    if (!query) {
      this.results = [];
      this.searching = false;
      return;
    }
    let out: OverlayItem[] | Promise<OverlayItem[]>;
    try {
      out = this.onSearch(query);
    } catch {
      out = [];
    }
    if (Array.isArray(out)) {
      this.results = out;
      this.searching = false;
      return;
    }
    this.searching = true;
    out.then(
      (items) => {
        if (seq !== this.searchSeq) return; // a newer keystroke won
        this.results = items;
        this.searching = false;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.requestRender();
      },
      () => {
        if (seq !== this.searchSeq) return;
        this.results = [];
        this.searching = false;
        this.requestRender();
      },
    );
  }

  /** Cached preview for an item; starts an async load and returns null while it runs. */
  private previewFor(item: OverlayItem): PreviewBlock[] | null {
    const cached = this.previewCache.get(item.key);
    if (cached === "loading") return null;
    if (cached) return cached;
    let out: PreviewBlock[] | Promise<PreviewBlock[]>;
    try {
      out = this.loadPreview(item);
    } catch {
      out = [];
    }
    if (Array.isArray(out)) {
      this.previewCache.set(item.key, out);
      return out;
    }
    this.previewCache.set(item.key, "loading");
    out.then(
      (blocks) => {
        this.previewCache.set(item.key, blocks);
        this.requestRender();
      },
      () => {
        this.previewCache.set(item.key, []);
        this.requestRender();
      },
    );
    return null;
  }

  handleInput(data: string): void {
    // Escape
    if (data === "\x1b") {
      if (this.searchInput.getValue()) {
        this.searchInput.setValue("");
        this.doSearch();
        this.requestRender();
        return;
      }
      this.onDone({ type: "close" });
      return;
    }

    // Navigation
    if (data === "\x1b[A") { // up
      this.moveSelection(-1);
      this.requestRender();
      return;
    }
    if (data === "\x1b[B") { // down
      this.moveSelection(1);
      this.requestRender();
      return;
    }
    if (data === "\t") {
      this.moveSelection(1);
      this.requestRender();
      return;
    }
    if (data === "\x1b[Z") { // shift+tab
      this.moveSelection(-1);
      this.requestRender();
      return;
    }

    // Actions
    if (data === "\r" || data === "\n") {
      const result = this.results[this.selectedIndex];
      if (result) {
        this.onDone({ type: "select", path: result.path ?? result.key });
      }
      return;
    }
    if (data === "\x15") { // ctrl+u
      this.searchInput.setValue("");
      this.doSearch();
      this.requestRender();
      return;
    }

    // Everything else → search input
    this.searchInput.handleInput(data);
    this.doSearch();
    this.requestRender();
  }

  private moveSelection(delta: number): void {
    const len = this.results.length;
    if (len === 0) return;
    this.selectedIndex = Math.max(0, Math.min(len - 1, this.selectedIndex + delta));

    const maxItems = this.getMaxListItems();
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + maxItems) {
      this.scrollOffset = this.selectedIndex - maxItems + 1;
    }
  }

  private getContentHeight(): number {
    const termRows = this.getTermRows();
    return Math.max(10, Math.floor(termRows * 0.80) - 2);
  }

  private getMaxListItems(): number {
    const contentH = this.getContentHeight();
    const available = contentH - LEFT_HEADER_LINES;
    return Math.max(1, Math.floor(available / 2));
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  render(width: number): string[] {
    const th = this.theme;
    const innerW = width - 2;
    const leftW = Math.max(30, Math.floor(innerW * 0.40));
    const rightW = innerW - leftW - 1;

    const targetH = this.getContentHeight();

    // Left panel: search + results
    const leftLines = this.renderLeftPanel(leftW, targetH);

    // Right panel: preview
    const selected = this.results[this.selectedIndex];
    const rightLines = selected
      ? this.buildPreview(selected, rightW, targetH)
      : this.centeredMessage(th.fg("dim", "(no session selected)"), rightW, targetH);

    // Assemble framed output
    const lines: string[] = [];
    const sep = th.fg("border", "│");

    // Top border
    lines.push(th.fg("border", "╭" + "─".repeat(leftW) + "┬" + "─".repeat(rightW) + "╮"));

    // Content rows
    for (let i = 0; i < targetH; i++) {
      lines.push(
        sep + padTo(leftLines[i] ?? "", leftW) + sep + padTo(rightLines[i] ?? "", rightW) + sep,
      );
    }

    // Bottom border with hints
    const footer = " " +
      th.fg("dim", "↑↓") + " " + th.fg("muted", "nav") + "  " +
      th.fg("dim", "⏎") + " " + th.fg("muted", "select") + "  " +
      th.fg("dim", "^U") + " " + th.fg("muted", "clear") + "  " +
      th.fg("dim", "esc") + " " + th.fg("muted", "close");

    lines.push(
      th.fg("border", "╰") + padTo(footer, leftW + 1 + rightW) + th.fg("border", "╯"),
    );

    return lines;
  }

  // ── Left panel ─────────────────────────────────────────────────────────────

  private renderLeftPanel(w: number, totalH: number): string[] {
    const th = this.theme;
    const lines: string[] = [];

    // Title + count
    const title = th.bold(th.fg("accent", " 🔍 Search"));
    const count = th.fg("dim", ` (${this.results.length})`);
    lines.push(title + count);

    // Search input
    const inputLines = this.searchInput.render(w - 5);
    lines.push(" " + th.fg("accent", "🔎") + " " + (inputLines[0] ?? ""));

    // Separator
    lines.push(th.fg("border", " " + "─".repeat(Math.max(1, w - 2))));

    // Results list
    const results = this.results;
    const maxItems = this.getMaxListItems();

    if (results.length === 0) {
      const msg = this.searching ? "(searching…)" : this.searchInput.getValue() ? "(no matches)" : "(type to search)";
      lines.push("");
      lines.push(th.fg("dim", "  " + msg));
    } else {
      const end = Math.min(results.length, this.scrollOffset + maxItems);
      for (let i = this.scrollOffset; i < end; i++) {
        const s = results[i];
        const isSel = i === this.selectedIndex;

        const name = s.title || "(unnamed)";
        const time = relativeTime(s.updatedAt);
        const msgs = `${s.messageCount}msg`;
        const proj = s.agent === "pi" ? s.project || projectName(s.cwd) : `${s.agent} · ${s.project || projectName(s.cwd)}`;

        // Line 1: cursor + name + time
        let primary: string;
        if (isSel) {
          primary = th.fg("accent", " ▸ ") + th.bold(truncateToWidth(name, w - 12)) + " " + th.fg("dim", time);
        } else {
          primary = "   " + th.fg("muted", truncateToWidth(name, w - 12)) + " " + th.fg("dim", time);
        }
        lines.push(truncateToWidth(primary, w));

        // Line 2: project + metadata
        const meta = `   ${th.fg("dim", proj)} · ${th.fg("dim", msgs)}`;
        lines.push(truncateToWidth(meta, w));
      }

      if (results.length > maxItems) {
        lines.push(th.fg("dim", `  ${this.scrollOffset + 1}–${end} of ${results.length}`));
      }
    }

    while (lines.length < totalH) lines.push("");
    return lines.slice(0, totalH);
  }

  // ── Right panel: preview ───────────────────────────────────────────────────

  private buildPreview(session: OverlayItem, w: number, h: number): string[] {
    const th = this.theme;
    const lines: string[] = [];

    // Header
    lines.push(truncateToWidth(" " + th.bold(th.fg("accent", session.title || "(unnamed)")), w));

    const msgs = `${session.messageCount} msgs`;
    const time = relativeTime(session.updatedAt);
    const cwd = session.cwd || "";
    lines.push(truncateToWidth(" " + th.fg("dim", `${session.agent} · ${msgs} · ${time} · ${cwd}`), w));
    lines.push(th.fg("border", " " + "─".repeat(Math.max(0, w - 2))));

    // Conversation preview
    const loaded = this.previewFor(session);
    const blocks = loaded ?? [];
    const headerH = lines.length;
    const contentH = h - headerH;

    if (blocks.length === 0 || contentH <= 0) {
      const emptyLines = this.centeredMessage(th.fg("dim", loaded === null ? "(loading…)" : "(no preview)"), w, Math.max(0, contentH));
      lines.push(...emptyLines);
      while (lines.length < h) lines.push("");
      return lines.slice(0, h);
    }

    const allContentLines: string[] = [];
    let lastRole: string | undefined;

    for (const block of blocks) {
      if (allContentLines.length > 0) allContentLines.push("");

      if (block.anchor) allContentLines.push(" " + th.fg("warning", "▶ match"));
      if (block.role === "user") {
        const pill = th.bold(th.inverse(th.fg("accent", " USER ")));
        allContentLines.push(" " + pill);

        const bgBlank = th.bg("userMessageBg", " ".repeat(w));
        allContentLines.push(bgBlank);

        const md = new Markdown(block.text, 1, 0, this.mdTheme, {
          bgColor: (text: string) => th.bg("userMessageBg", text),
          color: (text: string) => th.fg("userMessageText", text),
        });
        for (const line of md.render(w)) {
          allContentLines.push(th.bg("userMessageBg", padTo(line, w)));
        }
        allContentLines.push(bgBlank);
      } else {
        if (lastRole !== "assistant") {
          const pill = th.bold(th.inverse(th.fg("success", " AGENT ")));
          allContentLines.push(" " + pill);
        }

        const md = new Markdown(block.text, 1, 0, this.mdTheme);
        allContentLines.push(...md.render(w));
      }

      lastRole = block.role;
    }

    for (let i = 0; i < contentH; i++) {
      if (i < allContentLines.length) {
        lines.push(truncateToWidth(allContentLines[i], w));
      } else {
        lines.push("");
      }
    }

    return lines.slice(0, h);
  }

  private centeredMessage(msg: string, w: number, h: number): string[] {
    if (h <= 0) return [];
    const mid = Math.floor(h / 2);
    const vis = visibleWidth(msg);
    const padLeft = Math.max(0, Math.floor((w - vis) / 2));
    return Array.from({ length: h }, (_, i) => (i === mid ? " ".repeat(padLeft) + msg : ""));
  }

  invalidate(): void {}

  dispose(): void {
    this.previewCache.clear();
    this.searchSeq++;
  }
}
