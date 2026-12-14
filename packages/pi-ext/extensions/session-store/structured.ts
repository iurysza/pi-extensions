/**
 * Machine-readable search_sessions results for codemode scripts.
 *
 * Pi's codemode resolves a nested tool call to `result.structuredContent` when the tool declares
 * an `outputSchema` (pi-coding-agent `extensions/codemode/execute.js` `toScriptValue`); without
 * one, scripts get the joined text and must regex it. The direct LLM call keeps the compact text
 * from format.ts; `structuredContent` is never sent to the model.
 *
 * One discriminated union on `mode`, plus an `ok: false` failure shape, so a script can branch
 * without parsing: `const r = await tools.search_sessions({ query }); if (r.ok) r.hits[0].key`.
 * Snippets are plain text (Pilot's «match» markers removed). Unlike the text, the payload is not
 * cut to `max_chars`: `limit` and the read window already bound it.
 */

import { Type, type Static } from "typebox";
import type { LegacyHit } from "./format.js";
import { hitsFromSearch } from "./format.js";
import type { ListResponse, ReadResponse, SearchResponse, SessionSummary, SessionTags } from "./pilot-client.js";

const Backend = Type.Union([Type.Literal("pilot"), Type.Literal("legacy")]);
const Role = Type.Union([Type.Literal("user"), Type.Literal("assistant")]);
const Tags = Type.Record(Type.String(), Type.Array(Type.String()), { description: "Session tags, e.g. { project: [\"agent-infra\"] }." });
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

const SessionFields = {
  key: Type.String({ description: "Pass as session_id to read this session." }),
  id: Type.String(),
  agent: Type.String(),
  project: Type.String(),
  cwd: Type.String(),
  branch: Type.String(),
  title: Type.String(),
  updatedAt: Type.Number({ description: "Epoch ms." }),
  isSubagent: Type.Boolean(),
  parentKey: Type.Union([Type.String(), Type.Null()]),
  tags: Tags,
  file: Type.Optional(Type.String()),
};

export const SearchHitSchema = Type.Object({
  ...SessionFields,
  snippet: Type.String({ description: "Plain-text excerpt around the match." }),
  msgIdx: Type.Union([Type.Number(), Type.Null()], { description: "Pass as around_message to read the match in context." }),
  role: Type.Union([Role, Type.Null()]),
  matchCount: NullableNumber,
  messageCount: NullableNumber,
});

export const SessionRowSchema = Type.Object({
  ...SessionFields,
  preview: Type.String(),
  messageCount: Type.Number(),
  model: Type.String(),
});

export const ReadMessageSchema = Type.Object({
  idx: Type.Number({ description: "Message index (msgIdx)." }),
  role: Role,
  ts: Type.Number({ description: "Epoch ms." }),
  text: Type.String(),
  isMatch: Type.Boolean({ description: "The anchor turn the read was centered on." }),
  truncated: Type.Boolean(),
  originalChars: Type.Number(),
});

export const SearchSessionsOutput = Type.Union([
  Type.Object({
    ok: Type.Literal(true),
    mode: Type.Literal("search"),
    backend: Backend,
    query: Type.String(),
    matchMode: Type.String(),
    relaxedFrom: Type.Union([Type.String(), Type.Null()]),
    indexing: Type.Boolean(),
    truncated: Type.Boolean(),
    hiddenExcluded: Type.Number(),
    hits: Type.Array(SearchHitSchema),
  }),
  Type.Object({
    ok: Type.Literal(true),
    mode: Type.Literal("browse"),
    backend: Backend,
    total: NullableNumber,
    indexing: Type.Boolean(),
    hiddenExcluded: Type.Number(),
    sessions: Type.Array(SessionRowSchema),
  }),
  Type.Object({
    ok: Type.Literal(true),
    mode: Type.Literal("read"),
    backend: Backend,
    session: Type.Object({ ...SessionFields, model: Type.String(), messageCount: Type.Number(), resumeArgv: Type.Optional(Type.Array(Type.String())) }),
    totalMessages: Type.Number(),
    range: Type.Object({ startIdx: Type.Number(), endIdx: Type.Number() }),
    hasBefore: Type.Boolean(),
    hasAfter: Type.Boolean(),
    prevFrom: NullableNumber,
    nextFrom: NullableNumber,
    truncated: Type.Boolean(),
    messages: Type.Array(ReadMessageSchema),
  }),
  Type.Object({
    ok: Type.Literal(false),
    mode: Type.Union([Type.Literal("search"), Type.Literal("browse"), Type.Literal("read")]),
    error: Type.String(),
    code: Type.Optional(Type.String()),
    notFound: Type.Optional(Type.Boolean()),
  }),
], { description: "Discriminated by ok, then mode." });

export type SearchSessionsStructured = Static<typeof SearchSessionsOutput>;
export type StructuredHit = Static<typeof SearchHitSchema>;
type Backend = "pilot" | "legacy";
type Mode = "search" | "browse" | "read";

/** «a» -> a, whitespace collapsed. */
export function plainSnippet(snippet: string | undefined): string {
  return (snippet ?? "").replace(/[«»]/g, "").replace(/\s+/g, " ").trim();
}

const tagsOf = (tags: SessionTags | undefined): SessionTags => (tags && typeof tags === "object" ? tags : {});
const fileField = (file: string | undefined) => (file ? { file } : {});

export function structuredSearch(res: SearchResponse, backend: Backend): SearchSessionsStructured {
  const byKey = new Map(res.sessions.map((s) => [s.key, s] as const));
  const hits: StructuredHit[] = hitsFromSearch(res).map((h) => ({
    key: h.key,
    id: h.id,
    agent: h.agent,
    project: h.project,
    cwd: h.cwd,
    branch: h.branch,
    title: h.title,
    updatedAt: h.when,
    isSubagent: h.subagent,
    parentKey: h.parentKey,
    tags: tagsOf(h.tags),
    ...fileField(h.file),
    snippet: plainSnippet(h.snippet),
    msgIdx: h.msgIdx ?? null,
    role: h.role === "user" || h.role === "assistant" ? h.role : null,
    matchCount: h.matchCount ?? null,
    messageCount: byKey.get(h.key)?.messageCount ?? null,
  }));
  return {
    ok: true,
    mode: "search",
    backend,
    query: res.query,
    matchMode: res.matchMode,
    relaxedFrom: res.relaxedFrom ?? null,
    indexing: res.indexing === true,
    truncated: res.truncated === true,
    hiddenExcluded: res.hiddenExcluded ?? 0,
    hits,
  };
}

function sessionRow(s: SessionSummary): Static<typeof SessionRowSchema> {
  return {
    key: s.key,
    id: s.id,
    agent: s.agent,
    project: s.project,
    cwd: s.cwd,
    branch: s.branch,
    title: s.title,
    updatedAt: s.updatedAt,
    isSubagent: s.isSubagent,
    parentKey: s.parentKey ?? null,
    tags: tagsOf(s.tags),
    ...fileField(s.file),
    preview: s.preview ?? "",
    messageCount: s.messageCount,
    model: s.model ?? "",
  };
}

export function structuredBrowse(res: ListResponse, hiddenExcluded: number): SearchSessionsStructured {
  return {
    ok: true,
    mode: "browse",
    backend: "pilot",
    total: typeof res.total === "number" ? res.total : null,
    indexing: res.indexing === true,
    hiddenExcluded,
    sessions: res.sessions.map(sessionRow),
  };
}

export function structuredRead(res: ReadResponse, backend: Backend): SearchSessionsStructured {
  const s = res.session;
  return {
    ok: true,
    mode: "read",
    backend,
    session: {
      key: s.key,
      id: s.id,
      agent: s.agent,
      project: s.project,
      cwd: s.cwd,
      branch: s.branch,
      title: s.title,
      updatedAt: s.updatedAt,
      isSubagent: s.isSubagent,
      parentKey: s.parentKey ?? null,
      tags: tagsOf(s.tags),
      ...fileField(s.file),
      model: s.model ?? "",
      messageCount: s.messageCount,
      ...(s.resumeArgv ? { resumeArgv: s.resumeArgv } : {}),
    },
    totalMessages: res.totalMessages,
    range: { startIdx: res.range.startIdx, endIdx: res.range.endIdx },
    hasBefore: res.hasBefore,
    hasAfter: res.hasAfter,
    prevFrom: res.prevFrom ?? null,
    nextFrom: res.nextFrom ?? null,
    truncated: res.truncated,
    messages: res.messages.map((m) => ({
      idx: m.msgIdx,
      role: m.role,
      ts: m.ts,
      text: m.text,
      isMatch: m.isAnchor === true,
      truncated: m.truncated,
      originalChars: m.originalChars,
    })),
  };
}

/** Legacy (Pi-only db.ts) hits in the same shapes: search -> hits, browse -> sessions. */
export function structuredLegacy(mode: "search" | "browse", query: string, hits: LegacyHit[], hiddenExcluded: number): SearchSessionsStructured {
  const base = (h: LegacyHit) => {
    const id = h.path.split("/").pop()?.replace(/\.jsonl$/, "") ?? h.path;
    return {
      key: h.path,
      id,
      agent: "pi",
      project: h.cwd ? h.cwd.split("/").filter(Boolean).pop() ?? "" : "",
      cwd: h.cwd,
      branch: "",
      title: h.name ?? "",
      updatedAt: h.lastActivityAt,
      isSubagent: false,
      parentKey: null,
      tags: {},
      file: h.path,
    };
  };
  if (mode === "browse") {
    return {
      ok: true,
      mode: "browse",
      backend: "legacy",
      total: null,
      indexing: false,
      hiddenExcluded,
      sessions: hits.map((h) => ({ ...base(h), preview: plainSnippet(h.snippet), messageCount: h.messages, model: "" })),
    };
  }
  return {
    ok: true,
    mode: "search",
    backend: "legacy",
    query,
    matchMode: "legacy_fts",
    relaxedFrom: null,
    indexing: false,
    truncated: false,
    hiddenExcluded,
    hits: hits.map((h) => ({ ...base(h), snippet: plainSnippet(h.snippet), msgIdx: null, role: null, matchCount: null, messageCount: h.messages })),
  };
}

export function structuredError(mode: Mode, error: string, extra: { code?: string; notFound?: boolean } = {}): SearchSessionsStructured {
  return {
    ok: false,
    mode,
    error,
    ...(extra.code ? { code: extra.code } : {}),
    ...(extra.notFound ? { notFound: true } : {}),
  };
}
