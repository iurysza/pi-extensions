// The extension on a machine with Pilot: it must never create ~/.pi/agent/session-store.db,
// must nudge the daemon on agent_end, and must route the tool through the daemon.
// Own file (own process): db.ts reads HOME once at import time.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { readResponse, searchResponse, startMockDaemon, summary, writeFakeCli } from "./pilot-fixtures.mjs";

const saved = { HOME: process.env.HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, PILOT_SESSIONS_SCRIPT: process.env.PILOT_SESSIONS_SCRIPT };
const home = mkdtempSync(join(tmpdir(), "pilot-mode-test-"));
const cache = join(home, ".cache");
process.env.HOME = home;
process.env.XDG_CACHE_HOME = cache;
delete process.env.PILOT_SESSIONS_SCRIPT;

// A v4 Pilot install in the live mod location, plus a Pi transcript the catch-up scan would index.
writeFakeCli(join(home, ".config", "herdr-app", "mods", "pilot"));
const sessionDir = join(home, ".pi", "agent", "sessions", "project");
mkdirSync(sessionDir, { recursive: true });
const sessionFile = join(sessionDir, "cur.jsonl");
writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "cur", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/project" })}\n`);

const daemon = await startMockDaemon(cache, (op, params) => {
  if (op === "search") return searchResponse({ query: params.query, sessions: [summary({ key: `pi:${sessionFile}`, file: sessionFile }), summary()] });
  if (op === "read") return readResponse();
  if (op === "list") return { sessions: [summary({ key: `pi:${sessionFile}`, file: sessionFile, title: "Current" }), summary()], total: 2 };
  if (op === "sync") return { indexed: 1 };
  return {};
});

const { default: sessionStore, CATCH_UP_DELAY_MS } = await import("../../extensions/session-store/index.ts");
const dbPath = join(home, ".pi", "agent", "session-store.db");

after(async () => {
  mock.timers.reset();
  await daemon.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

function load() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  sessionStore({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, cmd) => commands.set(name, cmd),
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  return { handlers, tools, commands };
}

const sessionManager = { getSessionFile: () => sessionFile, getSessionId: () => "cur", getEntries: () => [] };
const ctx = { hasUI: true, sessionManager, ui: { setStatus() {} } };

test("session_start, agent_end and shutdown never create session-store.db", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers } = load();
  await handlers.get("session_start")({}, ctx);
  mock.timers.tick(CATCH_UP_DELAY_MS * 2);
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.reset();

  await handlers.get("agent_end")({}, ctx);
  // The nudge is fire-and-forget; wait for the daemon to see it.
  for (let i = 0; i < 50 && !daemon.requests.some((r) => r.op === "sync"); i++) await new Promise((r) => setTimeout(r, 10));
  await handlers.get("session_shutdown")({}, ctx);

  assert.equal(existsSync(dbPath), false, "session-store.db was created in Pilot mode");
  const sync = daemon.requests.find((r) => r.op === "sync");
  assert.deepEqual(sync?.params, { path: sessionFile });
});

test("search_sessions goes through the daemon and hides the current session", async () => {
  const { tools } = load();
  const tool = tools.get("search_sessions");
  assert.match(tool.description, /Never read raw JSONL session files directly/);
  const res = await tool.execute("t1", { query: "sqlite fts5" }, undefined, undefined, ctx);
  const text = res.content[0].text;
  assert.equal(res.details.backend, "pilot");
  assert.equal(res.details.via, "daemon");
  assert.ok(!text.includes(`key=pi:${sessionFile}`), text);
  assert.match(text, /Hid 1 hit/);
  const req = daemon.requests.findLast((r) => r.op === "search");
  assert.ok(req.params.excludeSession.includes(sessionFile));
  assert.equal(existsSync(dbPath), false);
});

test("read and browse modes reach the daemon", async () => {
  const { tools } = load();
  const tool = tools.get("search_sessions");
  const read = await tool.execute("t2", { session_id: "pi:/tmp/s/a.jsonl", around_message: 14 }, undefined, undefined, ctx);
  assert.match(read.content[0].text, /showing #11–#17/);
  const browse = await tool.execute("t3", {}, undefined, undefined, ctx);
  assert.match(browse.content[0].text, /recent session/);
  assert.equal(existsSync(dbPath), false);
});

test("telescope sessions provider reads through Pilot without opening the store", async () => {
  const { createSessionsProvider } = await import("../../extensions/pi-telescope/providers/sessions.ts");
  const provider = createSessionsProvider();
  // Pilot rows whose transcript is missing on disk (/tmp/s/a.jsonl) are dropped.
  const items = await provider.load("/");
  assert.deepEqual(items.map((i) => i.path), [sessionFile]);
  assert.equal(items[0].name, "Current");
  const found = await provider.search("sqlite");
  assert.deepEqual(found.map((i) => i.path), [sessionFile]);
  assert.ok(daemon.requests.some((r) => r.op === "list" && r.params.agent === "pi"));
  assert.ok(daemon.requests.some((r) => r.op === "search" && r.params.agent === "pi"));
  assert.equal(existsSync(dbPath), false);
});
