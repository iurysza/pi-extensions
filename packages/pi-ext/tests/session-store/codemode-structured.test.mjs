// search_sessions structured output, checked through Pi's real codemode runtime:
// executeCodemode() runs the script in QuickJS and resolves nested calls with toScriptValue().
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { runSearchSessions } from "../../extensions/session-store/search-tool.ts";
import { SearchSessionsOutput } from "../../extensions/session-store/structured.ts";
import { SearchSessionsParams } from "../../extensions/session-store/search-tool.ts";
import { readResponse, searchResponse, summary } from "./pilot-fixtures.mjs";

// execute.js is not in pi-coding-agent's export map; import it by file path next to dist/index.js.
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { executeCodemode } = await import(pathToFileURL(join(piDist, "extensions", "codemode", "execute.js")).href);

function deps(handler) {
  return {
    backend: () => "pilot",
    currentSession: () => ({ file: "/cur.jsonl", id: "cur" }),
    callPilot: async (op, params) => ({ kind: "ok", via: "daemon", data: { ok: true, ...handler(op, params) } }),
    legacy: { search: () => [], list: () => [], listFiles: () => [] },
  };
}

function legacyDeps(records) {
  return {
    backend: () => "legacy",
    currentSession: () => ({}),
    callPilot: async () => ({ kind: "unavailable", reason: "missing" }),
    legacy: { search: () => records.map((record) => ({ record, rank: 0 })), list: () => records, listFiles: () => [] },
  };
}

const twoHits = () =>
  searchResponse({
    sessions: [
      summary({ key: "pi:/s/a.jsonl", id: "a", tags: { project: ["agent-infra"], role: ["lead"] } }),
      summary({ key: "claude:b", id: "b", agent: "claude", project: "pilot", matchedMsgIdx: null, matchedRole: null, snippet: "«plain» b", matchCount: 3 }),
    ],
    messages: [
      { sessionKey: "claude:b", sessionId: "b", agent: "claude", sessionTitle: "B title", cwd: "/w/pilot", project: "pilot", branch: "dev", msgIdx: 9, role: "user", ts: 1_700_000_000_000, snippet: "msg «hit»", highlights: [], isSubagent: false, parentKey: null, score: 1 },
    ],
  });

/** Run a codemode script with search_sessions as the only callable tool. */
async function runScript(code, toolDeps) {
  const tool = { name: "search_sessions", description: "Search past sessions", parameters: SearchSessionsParams, outputSchema: SearchSessionsOutput };
  let n = 0;
  const ctx = {
    tools: [tool],
    sessionManager: { getBranch: () => [], getSessionId: () => "test" },
    executeTool: async (_name, args, { signal }) => {
      const out = await runSearchSessions(args, toolDeps, signal);
      return {
        toolCall: { id: `call-${n++}` },
        isError: false,
        result: { content: [{ type: "text", text: out.text }], details: out.details, structuredContent: out.structured },
      };
    },
  };
  const result = await executeCodemode("cm-1", { code }, undefined, undefined, ctx, {});
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("");
  return { result, text };
}

/** The script returns JSON; the tail of the codemode output is that JSON text. */
function scriptJson(text) {
  return JSON.parse(text.slice(text.indexOf("Output:\n") + "Output:\n".length).trim());
}

test("direct call text is unchanged; structured search payload is clean", async () => {
  const out = await runSearchSessions({ query: "sqlite fts5" }, deps(() => twoHits()));
  assert.match(out.text, /^2 hits for "sqlite fts5"/);
  assert.match(out.text, /\*\*SQLite\*\*/);
  const s = out.structured;
  assert.equal(s.ok, true);
  assert.equal(s.mode, "search");
  assert.deepEqual(s.hits.map((h) => [h.key, h.msgIdx, h.role]), [["pi:/s/a.jsonl", 14, "assistant"], ["claude:b", 9, "user"]]);
  assert.equal(s.hits[0].snippet, "…upgraded SQLite FTS5 indexer to one row per message…", "markers stripped");
  assert.deepEqual(s.hits[0].tags, { project: ["agent-infra"], role: ["lead"] });
  assert.deepEqual(s.hits[1].tags, {});
  assert.equal(s.hits[1].matchCount, 3);
  assert.equal(s.hits[1].snippet, "msg hit");
  assert.equal(s.hits[0].messageCount, 42);
});

test("codemode script receives search_sessions as a plain object (search, Promise.all)", async () => {
  const code = `
    const [a, b] = await Promise.all([
      tools.search_sessions({ query: "sqlite fts5" }),
      tools.search_sessions({ query: "other", agent: "claude" }),
    ]);
    return JSON.stringify({
      typeofA: typeof a, mode: a.mode, ok: a.ok,
      first: { key: a.hits[0].key, msgIdx: a.hits[0].msgIdx, snippet: a.hits[0].snippet, tags: a.hits[0].tags },
      keysB: b.hits.map((h) => h.key),
    });
  `;
  const { result, text } = await runScript(code, deps(() => twoHits()));
  assert.ok(!result.isError, text);
  const got = scriptJson(text);
  assert.equal(got.typeofA, "object");
  assert.equal(got.mode, "search");
  assert.equal(got.ok, true);
  assert.deepEqual(got.first, { key: "pi:/s/a.jsonl", msgIdx: 14, snippet: "…upgraded SQLite FTS5 indexer to one row per message…", tags: { project: ["agent-infra"], role: ["lead"] } });
  assert.deepEqual(got.keysB, ["pi:/s/a.jsonl", "claude:b"], "same order as the text hits");
});

test("codemode script: browse -> sessions[], read -> session + messages[] with isMatch", async () => {
  const handler = (op) => (op === "list" ? { sessions: [summary({ key: "k1" }), summary({ key: "k2", title: "Second" })], total: 2 } : readResponse());
  const code = `
    const list = await tools.search_sessions({ limit: 5 });
    const read = await tools.search_sessions({ session_id: list.sessions[0].key, around_message: 14 });
    const match = read.messages.find((m) => m.isMatch);
    return JSON.stringify({
      browse: { mode: list.mode, keys: list.sessions.map((s) => s.key), total: list.total, msgs: list.sessions[0].messageCount },
      read: { mode: read.mode, key: read.session.key, total: read.totalMessages, idxs: read.messages.map((m) => m.idx), match: match.idx, nextFrom: read.nextFrom, resume: read.session.resumeArgv },
    });
  `;
  const { result, text } = await runScript(code, deps(handler));
  assert.ok(!result.isError, text);
  const got = scriptJson(text);
  assert.deepEqual(got.browse, { mode: "browse", keys: ["k1", "k2"], total: 2, msgs: 42 });
  assert.deepEqual(got.read, { mode: "read", key: "pi:/tmp/s/a.jsonl", total: 42, idxs: [11, 12, 13, 14, 15, 16, 17], match: 14, nextFrom: 18, resume: ["pi", "--session", "/tmp/s/a.jsonl"] });
});

test("codemode script: errors and not-found are objects with ok=false, not thrown text", async () => {
  const toolDeps = {
    ...deps(() => ({})),
    callPilot: async (op) => (op === "read" ? { kind: "error", via: "daemon", code: "NOT_FOUND", error: "nope" } : { kind: "error", via: "cli", code: "CLI", error: "db locked" }),
  };
  const code = `
    const r = await tools.search_sessions({ session_id: "missing" });
    const s = await tools.search_sessions({ query: "x" });
    return JSON.stringify([[r.ok, r.mode, r.notFound, r.code], [s.ok, s.mode, s.code, s.error]]);
  `;
  const { result, text } = await runScript(code, toolDeps);
  assert.ok(!result.isError, text);
  assert.deepEqual(scriptJson(text), [[false, "read", true, "NOT_FOUND"], [false, "search", "CLI", "db locked"]]);
});

test("legacy backend: search and browse use the same shapes", async () => {
  const record = { path: "/h/.pi/agent/sessions/x/2026_abc.jsonl", id: "abc", cwd: "/w/agents2", name: "Fix pins", created_at: 0, last_activity_at: 5, user_message_count: 2, assistant_message_count: 3, total_entries: 9, file_size_bytes: 1, file_mtime: 1, indexed_at: 1, search_text: "fix the agents2 pins today" };
  const search = (await runSearchSessions({ query: "pins" }, legacyDeps([record]))).structured;
  assert.equal(search.mode, "search");
  assert.equal(search.backend, "legacy");
  assert.deepEqual([search.hits[0].key, search.hits[0].project, search.hits[0].title, search.hits[0].messageCount, search.hits[0].msgIdx], [record.path, "agents2", "Fix pins", 5, null]);
  const browse = (await runSearchSessions({}, legacyDeps([record]))).structured;
  assert.equal(browse.mode, "browse");
  assert.deepEqual([browse.sessions[0].key, browse.sessions[0].messageCount], [record.path, 5]);
});

test("outputSchema renders as a codemode type with the discriminants", async () => {
  const { renderToolOutputType } = await import("@earendil-works/pi-codemode/declarations");
  const type = renderToolOutputType(SearchSessionsOutput);
  assert.match(type, /mode: "search"/);
  assert.match(type, /mode: "browse"/);
  assert.match(type, /mode: "read"/);
  assert.match(type, /hits: /);
  assert.match(type, /isMatch: boolean/);
});
