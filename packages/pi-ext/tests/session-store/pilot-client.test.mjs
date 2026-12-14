import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  callDaemon,
  callPilot,
  detectPilot,
  discoverPilotScript,
  nudgeSync,
  paramsToArgv,
  readDaemonState,
  resetPilotClientForTests,
} from "../../extensions/session-store/pilot-client.ts";
import { cleanSnippet, formatBrowseResult, formatReadResult, formatSearchResult, SYNTAX_TIPS } from "../../extensions/session-store/format.ts";
import { modeOf, resolveLegacyPath, runSearchSessions } from "../../extensions/session-store/search-tool.ts";
import { windowTurns } from "../../extensions/session-store/legacy-read.ts";
import { readResponse, searchResponse, startMockDaemon, summary, TOKEN, writeFakeCli } from "./pilot-fixtures.mjs";

const scratch = mkdtempSync(join(tmpdir(), "pilot-client-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
/** A fresh fake machine: empty HOME and cache, no Pilot unless the test adds one. */
function machine() {
  const root = join(scratch, `m${n++}`);
  const home = join(root, "home");
  const cache = join(root, "cache");
  mkdirSync(home, { recursive: true });
  mkdirSync(cache, { recursive: true });
  resetPilotClientForTests();
  return { root, home, cache, env: { HOME: home, XDG_CACHE_HOME: cache, PATH: "/usr/bin:/bin" } };
}

// ── Discovery ──

test("no Pilot anywhere: legacy backend, callPilot reports unavailable", async () => {
  const m = machine();
  assert.deepEqual(detectPilot(m.env), { kind: "legacy", reason: "missing" });
  const res = await callPilot("search", { query: "x" }, { env: m.env });
  assert.equal(res.kind, "unavailable");
});

test("empty PILOT_SESSIONS_SCRIPT disables Pilot even with a live daemon", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, () => ({}));
  try {
    assert.deepEqual(detectPilot({ ...m.env, PILOT_SESSIONS_SCRIPT: "" }), { kind: "legacy", reason: "disabled" });
  } finally {
    await daemon.close();
  }
});

test("discovers the live Herdr mod, but only at schema v4+", () => {
  const m = machine();
  const modDir = join(m.home, ".config", "herdr-app", "mods", "pilot");
  writeFakeCli(modDir, { schema: "3" });
  assert.equal(discoverPilotScript(m.env).kind, "missing", "a v3 indexer has no read/facets/daemon");
  writeFakeCli(modDir, { schema: "4" });
  const found = discoverPilotScript(m.env);
  assert.equal(found.kind, "found");
  assert.equal(found.script.path, join(modDir, "session-index.mjs"));
  assert.equal(found.script.viaNode, true);
});

test("falls back to the dev checkout when the mod is missing", () => {
  const m = machine();
  const dev = join(m.home, "dev", "personal", "tools", "herdr", "pilot", "mod", "pilot");
  writeFakeCli(dev);
  assert.equal(discoverPilotScript(m.env).script.path, join(dev, "session-index.mjs"));
});

test("finds pilot-sessions on PATH through its bin/ -> mod/pilot layout", () => {
  const m = machine();
  const pilotRoot = join(m.root, "pilot-repo");
  writeFakeCli(join(pilotRoot, "mod", "pilot"));
  mkdirSync(join(pilotRoot, "bin"), { recursive: true });
  writeFileSync(join(pilotRoot, "bin", "pilot-sessions"), "#!/bin/sh\n", { mode: 0o755 });
  const found = discoverPilotScript({ ...m.env, PATH: `${join(pilotRoot, "bin")}:/usr/bin` });
  assert.equal(found.kind, "found");
  assert.equal(found.script.viaNode, false);
});

/** A fake Go engine at ~/.local/bin/pilot-sessions-native: echoes its argv as JSON and logs it. */
function writeFakeNative(home, { mode = 0o755 } = {}) {
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "pilot-sessions-native");
  const log = join(dir, "calls.log");
  writeFileSync(
    path,
    `#!${process.execPath}
const argv = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + "\\n");
if (argv[0] === "serve") process.exit(0);
process.stdout.write(JSON.stringify({ ok: true, engine: "go", op: argv[0], argv: argv.slice(1), sessions: [] }));
`,
    { mode },
  );
  // writeFileSync keeps an existing file's mode; force the requested one.
  chmodSync(path, mode);
  return { path, log };
}

function loggedCalls(log) {
  try {
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

test("prefers the Go native engine over the Herdr mod and dev checkout", () => {
  const m = machine();
  writeFakeCli(join(m.home, ".config", "herdr-app", "mods", "pilot"));
  writeFakeCli(join(m.home, "dev", "personal", "tools", "herdr", "pilot", "mod", "pilot"));
  const native = writeFakeNative(m.home);
  const found = discoverPilotScript(m.env);
  assert.equal(found.kind, "found");
  assert.deepEqual(found.script, { path: native.path, viaNode: false });
  assert.equal(found.schemaVersion, 4);
});

test("falls back to session-index.mjs when the native engine is absent or not executable", () => {
  const m = machine();
  const modDir = join(m.home, ".config", "herdr-app", "mods", "pilot");
  writeFakeCli(modDir);
  assert.deepEqual(discoverPilotScript(m.env).script, { path: join(modDir, "session-index.mjs"), viaNode: true });
  writeFakeNative(m.home, { mode: 0o644 });
  assert.deepEqual(discoverPilotScript(m.env).script, { path: join(modDir, "session-index.mjs"), viaNode: true }, "a non-executable file is skipped");
});

test("PILOT_SESSIONS_SCRIPT / PILOT_SESSIONS_BIN still win over the native engine", () => {
  const m = machine();
  writeFakeNative(m.home);
  const cli = writeFakeCli(join(m.root, "cli"));
  assert.equal(discoverPilotScript({ ...m.env, PILOT_SESSIONS_SCRIPT: cli }).script.path, cli);
  assert.equal(discoverPilotScript({ ...m.env, PILOT_SESSIONS_BIN: "" }).kind, "disabled");
});

test("cold call with the native engine: runs it directly and wakes it with serve --detach", async () => {
  const m = machine();
  writeFakeCli(join(m.home, ".config", "herdr-app", "mods", "pilot"), { body: `process.stdout.write(JSON.stringify({ ok: true, engine: "node" }));` });
  const native = writeFakeNative(m.home);
  const res = await callPilot("search", { query: "x", maxChars: 900 }, { env: m.env });
  assert.equal(res.kind, "ok");
  assert.equal(res.via, "cli");
  assert.equal(res.data.engine, "go");
  assert.deepEqual(res.data.argv, ["--query", "x", "--max-chars", "900"]);
  // serve --detach is spawned detached; give it a moment to log.
  for (let i = 0; i < 50 && !loggedCalls(native.log).some((a) => a[0] === "serve"); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(loggedCalls(native.log).some((a) => a.join(" ") === "serve --detach"), "warm daemon started through the Go engine");
});

test("daemon state needs version 2, a live pid, and a token", async () => {
  const m = machine();
  const d1 = await startMockDaemon(m.cache, () => ({}), { version: 1 });
  assert.equal(readDaemonState(m.env), null);
  await d1.close();
  const d2 = await startMockDaemon(m.cache, () => ({}), { pid: 999_999_99 });
  assert.equal(readDaemonState(m.env), null, "dead pid");
  await d2.close();
  const d3 = await startMockDaemon(m.cache, () => ({}));
  assert.equal(readDaemonState(m.env).token, TOKEN);
  assert.deepEqual(detectPilot(m.env), { kind: "pilot", script: null, daemon: true });
  await d3.close();
});

// ── Transport ──

test("daemon round-trip: token, op and camelCase params on one NDJSON line", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, (op, params) => (op === "search" ? searchResponse({ query: params.query }) : {}));
  try {
    const res = await callPilot("search", { query: "sqlite fts5", maxChars: 6000, excludeSession: ["a", "b"], agent: undefined }, { env: m.env });
    assert.equal(res.kind, "ok");
    assert.equal(res.via, "daemon");
    assert.equal(res.data.sessions[0].key, "pi:/tmp/s/a.jsonl");
    const [req] = daemon.requests;
    assert.equal(req.token, TOKEN);
    assert.equal(req.op, "search");
    assert.deepEqual(req.params, { query: "sqlite fts5", maxChars: 6000, excludeSession: ["a", "b"] }, "undefined params are dropped");
  } finally {
    await daemon.close();
  }
});

test("wrong token: UNAUTHORIZED is final, no CLI retry", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, () => ({}));
  writeFileSync(join(m.cache, "pilot", "daemon.token"), "cd".repeat(32));
  const cli = writeFakeCli(join(m.root, "cli"));
  try {
    const res = await callPilot("search", { query: "x" }, { env: { ...m.env, PILOT_SESSIONS_SCRIPT: cli } });
    assert.deepEqual([res.kind, res.code], ["error", "UNAUTHORIZED"]);
  } finally {
    await daemon.close();
  }
});

test("NOT_FOUND from the daemon is passed through", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, () => {
    throw Object.assign(new Error("no such session"), { code: "NOT_FOUND" });
  });
  try {
    const res = await callPilot("read", { session: "nope" }, { env: m.env });
    assert.deepEqual([res.kind, res.code], ["error", "NOT_FOUND"]);
  } finally {
    await daemon.close();
  }
});

test("daemon timeout falls back to the CLI", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, () => "__hang__");
  const cli = writeFakeCli(join(m.root, "cli"));
  try {
    const res = await callPilot("search", { query: "x", limit: 5 }, { env: { ...m.env, PILOT_SESSIONS_SCRIPT: cli }, daemonTimeoutMs: 150 });
    assert.equal(res.kind, "ok");
    assert.equal(res.via, "cli");
  } finally {
    await daemon.close();
  }
});

test("no daemon: CLI fallback maps params to kebab flags", async () => {
  const m = machine();
  const cli = writeFakeCli(join(m.root, "cli"));
  const res = await callPilot("search", { query: "herdr-t3", maxChars: 900, group: true, excludeSession: ["k1", "k2"], skip: false }, { env: { ...m.env, PILOT_SESSIONS_SCRIPT: cli } });
  assert.equal(res.kind, "ok");
  assert.equal(res.via, "cli");
  assert.equal(res.data.op, "search");
  assert.deepEqual(res.data.argv, ["--query", "herdr-t3", "--max-chars", "900", "--group", "--exclude-session", "k1", "--exclude-session", "k2"]);
});

test("CLI { ok: false } becomes an error result", async () => {
  const m = machine();
  const cli = writeFakeCli(join(m.root, "cli"), { body: `process.stdout.write(JSON.stringify({ ok: false, error: "db locked" })); process.exit(1);` });
  const res = await callPilot("list", {}, { env: { ...m.env, PILOT_SESSIONS_SCRIPT: cli } });
  assert.deepEqual([res.kind, res.error], ["error", "db locked"]);
});

test("paramsToArgv is stable for every value kind", () => {
  assert.deepEqual(paramsToArgv({ around: 0, messageLimit: 3, flag: true, off: false, nothing: null, list: [] }), ["--around", "0", "--message-limit", "3", "--flag"]);
});

test("nudgeSync sends op sync with the path and never spawns without a daemon", async () => {
  const m = machine();
  assert.equal(await nudgeSync("/tmp/x.jsonl", m.env), false);
  const daemon = await startMockDaemon(m.cache, () => ({ indexed: 1 }));
  try {
    assert.equal(await nudgeSync("/tmp/x.jsonl", m.env), true);
    assert.deepEqual(daemon.requests.map((r) => [r.op, r.params]), [["sync", { path: "/tmp/x.jsonl" }]]);
  } finally {
    await daemon.close();
  }
});

test("callDaemon rejects quickly when nothing listens on the port", async () => {
  const m = machine();
  const daemon = await startMockDaemon(m.cache, () => ({}));
  await daemon.close();
  await assert.rejects(callDaemon("ping", {}, { env: m.env, timeoutMs: 500 }), /CONNECT|ECONNREFUSED|closed/i);
});

// ── Formatters ──

test("snippet markers become bold and stay balanced after a cut", () => {
  assert.equal(cleanSnippet("a «b» c"), "a **b** c");
  const cut = cleanSnippet(`${"x".repeat(230)} «long match»`, 240);
  assert.equal((cut.match(/\*\*/g) ?? []).length % 2, 0);
});

test("search format: header, key, msg#, bold snippet, drill-down hint", () => {
  const text = formatSearchResult({ ok: true, ms: 4.1, ...searchResponse() });
  assert.match(text, /^1 hit for "sqlite fts5" \(best · fts_and · 4ms\)/);
  assert.match(text, /\[1\] pi · pilot · main · 2h ago · key=pi:\/tmp\/s\/a\.jsonl · msg#14 \(assistant\)/);
  assert.match(text, /> …upgraded \*\*SQLite\*\* \*\*FTS5\*\* indexer/);
  assert.match(text, /Drill down: search_sessions\(session_id="pi:\/tmp\/s\/a\.jsonl", around_message=14, window=3\)/);
});

test("search format: honest notes and zero-hit tips", () => {
  const text = formatSearchResult({ ok: true, ...searchResponse({ sessions: [], relaxedFrom: "and", hiddenExcluded: 2, indexing: true }) });
  assert.match(text, /^0 hits/);
  assert.match(text, /Relaxed from AND to OR/);
  assert.match(text, /Hid 2 hit\(s\) from the current session/);
  assert.match(text, /backfill in progress/);
  assert.ok(text.includes(SYNTAX_TIPS));
});

test("search format: max_chars drops whole hits and says so", () => {
  const sessions = Array.from({ length: 20 }, (_, i) => summary({ key: `pi:/s/${i}.jsonl`, snippet: "«x» ".repeat(50) }));
  const text = formatSearchResult({ ok: true, ...searchResponse({ sessions }) }, { maxChars: 1500 });
  assert.ok(text.length <= 1500, `${text.length} chars`);
  assert.match(text, /Output truncated/);
  assert.ok(!/\[20\]/.test(text));
});

test("grouped search prefers message hits for msg# but keeps session order", () => {
  const res = searchResponse({
    sessions: [summary({ key: "k1", matchedMsgIdx: null }), summary({ key: "k2", matchedMsgIdx: null })],
    messages: [{ sessionKey: "k2", sessionId: "2", agent: "codex", sessionTitle: "Two", cwd: "", project: "p2", branch: "", msgIdx: 7, role: "user", ts: Date.now(), snippet: "«hit»", highlights: [], isSubagent: false, parentKey: null, score: 1 }],
  });
  const text = formatSearchResult({ ok: true, ...res });
  assert.ok(text.indexOf("key=k1") < text.indexOf("key=k2"));
  assert.match(text, /\[2\] codex · p2 · .*key=k2 · msg#7 \(user\)/);
});

test("read format: range header, MATCH anchor, pagination cursors", () => {
  const text = formatReadResult({ ok: true, ...readResponse() });
  assert.match(text, /^Session: Session Search v2 research \(pi · pilot · main · 42 turns · showing #11–#17\)/);
  assert.match(text, /\[msg#14 · assistant · 1h ago · MATCH\]/);
  assert.match(text, /More: prev from=0 \| next from=18$/);
});

test("browse format lists recent sessions with keys", () => {
  const text = formatBrowseResult({ ok: true, sessions: [summary()], total: 6671 }, { hiddenExcluded: 1 });
  assert.match(text, /^1 recent session of 6671/);
  assert.match(text, /42 msgs · key=pi:\/tmp\/s\/a\.jsonl/);
  assert.match(text, /Hid 1 hit/);
});

// ── Tool modes (Pilot backend, injected transport) ──

function pilotDeps(handler, current = { file: "/cur.jsonl", id: "cur" }) {
  const calls = [];
  return {
    calls,
    deps: {
      backend: () => "pilot",
      currentSession: () => current,
      callPilot: async (op, params) => {
        calls.push([op, params]);
        return { kind: "ok", via: "daemon", data: { ok: true, ...handler(op, params) } };
      },
      legacy: { search: () => assert.fail("legacy used"), list: () => assert.fail("legacy used"), listFiles: () => [] },
    },
  };
}

test("mode selection: session_id > query > browse", () => {
  assert.equal(modeOf({ session_id: "k", query: "q" }), "read");
  assert.equal(modeOf({ query: "  q " }), "search");
  assert.equal(modeOf({ query: "   " }), "browse");
  assert.equal(modeOf({}), "browse");
});

test("discover: filters and self-exclusion reach Pilot; limit clamps to 20", async () => {
  const { calls, deps } = pilotDeps(() => searchResponse());
  const out = await runSearchSessions({ query: "sqlite", agent: "pi", project: "pilot", days: 7, branch: "main", role: "user", limit: 99, exclude_session_ids: ["other"] }, deps);
  const [op, params] = calls[0];
  assert.equal(op, "search");
  assert.deepEqual(
    { ...params },
    { query: "sqlite", sort: "best", role: "user", limit: 20, agent: "pi", project: "pilot", cwd: undefined, days: 7, branch: "main", excludeSession: ["other", "/cur.jsonl", "pi:/cur.jsonl", "cur"], maxChars: 6000 },
  );
  assert.equal(out.details.mode, "search");
});

test("discover: include_current drops the self-exclusion; agent=all is not sent", async () => {
  const { calls, deps } = pilotDeps(() => searchResponse());
  await runSearchSessions({ query: "x", agent: "all", include_current: true }, deps);
  assert.equal(calls[0][1].agent, undefined);
  assert.equal(calls[0][1].excludeSession.length, 0);
});

test("discover: hides the current session even if the indexer ignored excludeSession", async () => {
  const { deps } = pilotDeps(() => searchResponse({ sessions: [summary({ key: "pi:/cur.jsonl", file: "/cur.jsonl" }), summary({ key: "pi:/other.jsonl" })], hiddenExcluded: 0 }));
  const out = await runSearchSessions({ query: "x" }, deps);
  assert.ok(!out.text.includes("key=pi:/cur.jsonl"));
  assert.equal(out.details.hiddenExcluded, 1);
  assert.match(out.text, /Hid 1 hit/);
});

test("read: maps session_id/around/window/tail/max_chars to the read op with clamps", async () => {
  const { calls, deps } = pilotDeps(() => readResponse());
  const out = await runSearchSessions({ session_id: "pi:/tmp/s/a.jsonl", around_message: 14, window: 99, max_chars: 3000 }, deps);
  assert.deepEqual(calls[0], ["read", { session: "pi:/tmp/s/a.jsonl", around: 14, window: 15, from: undefined, tail: undefined, role: undefined, maxChars: 3000 }]);
  assert.match(out.text, /MATCH/);
  assert.equal(out.details.mode, "read");
});

test("read: NOT_FOUND gives a clear message", async () => {
  const deps = { ...pilotDeps(() => ({})).deps, callPilot: async () => ({ kind: "error", via: "daemon", code: "NOT_FOUND", error: "x" }) };
  const out = await runSearchSessions({ session_id: "nope" }, deps);
  assert.match(out.text, /No session found for session_id="nope"/);
});

test("browse: list with filters, current session dropped, limit respected", async () => {
  const sessions = [summary({ key: "pi:/cur.jsonl", file: "/cur.jsonl" }), ...Array.from({ length: 5 }, (_, i) => summary({ key: `k${i}` }))];
  const { calls, deps } = pilotDeps(() => ({ sessions, total: 6 }));
  const out = await runSearchSessions({ project: "pilot", limit: 3 }, deps);
  assert.deepEqual(calls[0], ["list", { agent: undefined, project: "pilot", cwd: undefined, days: undefined, branch: undefined, limit: 4 }]);
  assert.match(out.text, /^3 recent sessions of 6/);
  assert.ok(!out.text.includes("/cur.jsonl"));
});

// ── Legacy helpers ──

test("legacy read window: around/window, anchor, caps, cursors", () => {
  const turns = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", ts: 0, text: `t${i} ${"y".repeat(i === 10 ? 5000 : 10)}` }));
  const w = windowTurns(turns, { around: 10, window: 2 });
  assert.deepEqual(w.messages.map((m) => m.msgIdx), [8, 9, 10, 11, 12]);
  assert.equal(w.messages[2].isAnchor, true);
  assert.equal(w.messages[2].truncated, true, "anchor capped at 4000");
  assert.deepEqual([w.hasBefore, w.hasAfter, w.nextFrom], [true, true, 13]);
  const tail = windowTurns(turns, { tail: 3 });
  assert.deepEqual(tail.messages.map((m) => m.msgIdx), [27, 28, 29]);
  assert.equal(tail.hasAfter, false);
  const budget = windowTurns(turns, { from: 0, limit: 40, maxChars: 500 });
  assert.equal(budget.truncated, true);
});

test("legacy path resolution: path, pi: key, bare id; other harness keys need Pilot", () => {
  const m = machine();
  const file = join(m.root, "2026-01-01_abc-123.jsonl");
  writeFileSync(file, "");
  assert.equal(resolveLegacyPath(file, () => []), file);
  assert.equal(resolveLegacyPath(`pi:${file}`, () => []), file);
  assert.equal(resolveLegacyPath("abc-123", () => [file]), file);
  assert.equal(resolveLegacyPath("codex:/x/y", () => [file]), null);
});
