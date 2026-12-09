import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildPayload, main, parseCli, postTask } from "./send-task.mjs";

const SCRIPT = fileURLToPath(new URL("./send-task.mjs", import.meta.url));
const KEY = "test-key-123";

function startServer(respond = { status: 200, body: '{"ok":true}' }) {
  const received = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ method: req.method, headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(respond.status, { "Content-Type": "application/json" });
      res.end(respond.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/webhook`,
        received,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function runScript(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

test("buildPayload: --ping sends the ping task", () => {
  assert.deepEqual(buildPayload(parseCli(["--ping"])), { task: "ping" });
});

test("buildPayload: from, task and JSON object context", () => {
  const payload = buildPayload(
    parseCli(["--from", "pi", "--task", "Review the open PR", "--context", '{"repo":"iurysza/pi-extensions"}']),
  );
  assert.deepEqual(payload, {
    from: "pi",
    task: "Review the open PR",
    context: { repo: "iurysza/pi-extensions" },
  });
});

test("buildPayload: rejects missing task and non-object context", () => {
  assert.throws(() => buildPayload(parseCli(["--from", "pi"])), /--from and --task are required/);
  assert.throws(
    () => buildPayload(parseCli(["--from", "pi", "--task", "x", "--context", "[1]"])),
    /must be a JSON object/,
  );
  assert.throws(
    () => buildPayload(parseCli(["--from", "pi", "--task", "x", "--context", "{bad"])),
    /must be valid JSON/,
  );
});

test("postTask: sends both auth headers and the JSON body", async () => {
  const server = await startServer();
  try {
    const result = await postTask({ url: server.url, key: KEY, payload: { task: "ping" } });
    assert.equal(result.status, 200);
    assert.equal(server.received.length, 1);
    const [req] = server.received;
    assert.equal(req.method, "POST");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    assert.equal(req.headers["x-automation-key"], KEY);
    assert.deepEqual(req.body, { task: "ping" });
  } finally {
    await server.close();
  }
});

test("end to end: script posts a task and exits 0 on HTTP 200 without printing the key", async () => {
  const server = await startServer();
  try {
    const env = { ...process.env, GROKBOT_WEBHOOK_URL: server.url, GROKBOT_WEBHOOK_KEY: KEY };
    const result = await runScript(
      ["--from", "pi", "--task", "Review the open PR", "--context", '{"pr_url":"https://example.test/pull/8"}'],
      env,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /HTTP 200/);
    assert.ok(!result.stdout.includes(KEY), "key must never be printed");
    assert.deepEqual(server.received[0].body, {
      from: "pi",
      task: "Review the open PR",
      context: { pr_url: "https://example.test/pull/8" },
    });
  } finally {
    await server.close();
  }
});

test("end to end: non-200 response exits 1", async () => {
  const server = await startServer({ status: 401, body: '{"error":"unauthorized"}' });
  try {
    const env = { ...process.env, GROKBOT_WEBHOOK_URL: server.url, GROKBOT_WEBHOOK_KEY: KEY };
    const result = await runScript(["--ping"], env);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HTTP 401/);
  } finally {
    await server.close();
  }
});

test("missing env vars exit 2 and do not send anything", async () => {
  const errors = [];
  const code = await main(["--ping"], { PATH: process.env.PATH }, {
    out: () => {},
    err: (line) => errors.push(line),
    fetchImpl: () => {
      throw new Error("fetch must not be called");
    },
  });
  assert.equal(code, 2);
  assert.match(errors[0], /Missing GROKBOT_WEBHOOK_URL or GROKBOT_WEBHOOK_KEY/);
});
