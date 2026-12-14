// Test doubles for Herdr Pilot's session index: a loopback NDJSON daemon that speaks the locked
// contract, and a fake schema-v4 `session-index.mjs` CLI that echoes its argv as JSON.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export const TOKEN = "ab".repeat(32);

/**
 * Start a mock daemon and write daemon.json + daemon.token under `${cacheDir}/pilot`.
 * `handle(op, params)` returns the payload (merged into `{ id, ok: true, ms }`) or throws
 * `{ code, message }` for an error frame. Every received frame is recorded in `requests`.
 */
export async function startMockDaemon(cacheDir, handle, { version = 2, pid = process.pid } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let authed = false;
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", async (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line);
        requests.push(req);
        if (!authed) {
          const given = Buffer.from(String(req.token ?? ""));
          const want = Buffer.from(TOKEN);
          if (given.length !== want.length || !timingSafeEqual(given, want)) {
            socket.end(`${JSON.stringify({ id: req.id, ok: false, code: "UNAUTHORIZED", error: "bad token" })}\n`);
            return;
          }
          authed = true;
        }
        try {
          const payload = await handle(req.op, req.params ?? {});
          if (payload === "__hang__") continue;
          socket.write(`${JSON.stringify({ id: req.id, ok: true, ms: 1.2, ...payload })}\n`);
        } catch (err) {
          socket.write(`${JSON.stringify({ id: req.id, ok: false, code: err.code ?? "INTERNAL", error: err.message ?? "boom" })}\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = join(cacheDir, "pilot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "daemon.json"), JSON.stringify({ version, schemaVersion: "4", pid, port, dbPath: join(dir, "sessions.sqlite"), startedAt: Date.now() }));
  writeFileSync(join(dir, "daemon.token"), TOKEN, { mode: 0o600 });
  return {
    port,
    requests,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A fake v4 indexer: prints `{ ok: true, op, argv, sessions: [...] }`. `serve` exits silently. */
export function writeFakeCli(dir, { schema = "4", body } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "session-index.mjs");
  writeFileSync(
    path,
    `const INDEX_SCHEMA_VERSION = "${schema}";
const [op, ...argv] = process.argv.slice(2);
if (op === "serve") process.exit(0);
${body ?? `process.stdout.write(JSON.stringify({ ok: true, op, argv, query: "", sort: "best", matchMode: "fts_and", relaxedFrom: null, indexing: false, truncated: false, hiddenExcluded: 0, sessions: [] }));`}
`,
  );
  chmodSync(path, 0o755);
  return path;
}

export function summary(overrides = {}) {
  return {
    key: "pi:/tmp/s/a.jsonl",
    id: "a",
    agent: "pi",
    title: "Session Search v2 research",
    preview: "research session search",
    snippet: "…upgraded «SQLite» «FTS5» indexer to one row per message…",
    matchedMsgIdx: 14,
    matchedRole: "assistant",
    cwd: "/work/dev/pilot",
    project: "pilot",
    branch: "main",
    model: "m",
    meta: "",
    file: "/tmp/s/a.jsonl",
    updatedAt: Date.now() - 2 * 3_600_000,
    createdAt: 0,
    messageCount: 42,
    isSubagent: false,
    parentKey: null,
    ...overrides,
  };
}

export function searchResponse(overrides = {}) {
  return {
    query: "sqlite fts5",
    sort: "best",
    matchMode: "fts_and",
    relaxedFrom: null,
    indexing: false,
    remaining: 0,
    truncated: false,
    hiddenExcluded: 0,
    totalSessionsMatched: 1,
    sessions: [summary()],
    ...overrides,
  };
}

export function readResponse(overrides = {}) {
  const messages = [];
  for (let i = 11; i <= 17; i++) {
    messages.push({ msgIdx: i, role: i % 2 ? "user" : "assistant", ts: Date.now() - 3_600_000, text: `turn ${i} text`, truncated: false, originalChars: 11, ...(i === 14 ? { isAnchor: true } : {}) });
  }
  return {
    session: { ...summary(), resumeArgv: ["pi", "--session", "/tmp/s/a.jsonl"] },
    totalMessages: 42,
    range: { startIdx: 11, endIdx: 17 },
    hasBefore: true,
    hasAfter: true,
    prevFrom: 0,
    nextFrom: 18,
    truncated: false,
    totalChars: 77,
    messages,
    ...overrides,
  };
}
