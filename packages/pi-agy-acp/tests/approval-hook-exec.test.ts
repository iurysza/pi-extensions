// Direct execution tests for generated hook script (Issue #5 regression).
// Verifies that the generated script always emits a valid JSON object on stdout,
// never a bare string scalar like "deny" or "allow".
//
// Run: npm test

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { hookScriptSource } from "../src/approval-hook.js";

let server: http.Server | null = null;

afterEach(async () => {
	if (server) {
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = null;
	}
});

async function runHookScript(
	scriptContent: string,
	stdinText: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-exec-"));
	const scriptFile = path.join(tmpDir, "hook.js");
	fs.writeFileSync(scriptFile, scriptContent, { mode: 0o700 });
	try {
		const proc = spawn("node", [scriptFile], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		proc.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		proc.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		proc.stdin?.write(stdinText);
		proc.stdin?.end();
		const code = await new Promise<number | null>((resolve) => {
			proc.on("close", resolve);
		});
		return { stdout, stderr, code };
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function startStubServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<number> {
	return new Promise((resolve) => {
		server = http.createServer(handler);
		server.listen(0, "127.0.0.1", () => {
			const addr = server!.address();
			resolve(typeof addr === "object" && addr ? addr.port : 0);
		});
	});
}

const stdinPayload = JSON.stringify({
	toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
	stepIdx: 1,
	conversationId: "conv-1",
});

/** Run the generated hook and parse its verdict. agy needs a JSON object on
 *  stdout: a bare string scalar like "deny" fails the deepEqual below. */
async function hookVerdict(port: number, deadlineMs = 5000): Promise<unknown> {
	const { stdout, code } = await runHookScript(hookScriptSource({ port, token: "test-token", deadlineMs }), stdinPayload);
	assert.equal(code, 0);
	return JSON.parse(stdout);
}

/** Bridge stub: answers the POST with `post`, then each poll with the next
 *  `polls` entry (the last one repeats). Rejects requests without the token. */
function startBridge(post: unknown, polls: Array<{ status?: number; body: unknown }> = []): Promise<number> {
	let poll = 0;
	return startStubServer((req, res) => {
		const reply = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(typeof body === "string" ? body : JSON.stringify(body));
		};
		if (req.headers["x-bridge-token"] !== "test-token") return reply(403, { error: "bad token" });
		if (req.method === "POST" && req.url === "/approval") return reply(200, post);
		if (req.method === "GET" && req.url === "/approval/ticket-1" && polls.length > 0) {
			const next = polls[Math.min(poll++, polls.length - 1)];
			return reply(next.status ?? 200, next.body);
		}
		reply(404, { error: "not found" });
	});
}

const ticket = { ticket: "ticket-1" };
const pending = { body: { status: "pending" } };

for (const c of [
	{
		name: "direct terminal deny from POST",
		post: { decision: "deny", reason: "tool not in matcher set" },
		expected: { decision: "deny", reason: "tool not in matcher set" },
	},
	{
		name: "pending ticket, then terminal deny from polling",
		post: ticket,
		polls: [pending, { body: { decision: "deny", reason: "no active antigravity turn" } }],
		expected: { decision: "deny", reason: "no active antigravity turn" },
	},
	{
		name: "terminal allow from polling",
		post: ticket,
		polls: [{ body: { decision: "allow" } }],
		expected: { decision: "allow" },
	},
	{
		name: "404 unknown ticket during polling fails closed",
		post: ticket,
		polls: [{ status: 404, body: { error: "unknown ticket" } }],
		expected: { decision: "deny", reason: "gate returned no decision" },
	},
	{
		name: "malformed POST body fails closed",
		post: "<html>not json</html>",
		expected: { decision: "deny", reason: "approval gate unreachable (bridge down?)" },
	},
	{
		name: "perpetually pending ticket fails closed at the deadline",
		post: ticket,
		polls: [pending],
		// 700ms: generous headroom for the initial POST (the exact deadline
		// reason requires the POST to complete inside the window) while the
		// 500ms poll sleep still forces loop exit well under a second.
		deadlineMs: 700,
		expected: { decision: "deny", reason: "approval gate deadline exceeded" },
	},
]) {
	test(`hook execution: ${c.name}`, async () => {
		assert.deepEqual(await hookVerdict(await startBridge(c.post, c.polls), c.deadlineMs), c.expected);
	});
}

test("hook execution: unreachable bridge fails closed", async () => {
	// Pick an inactive port by binding and immediately closing
	const deadPort = await startStubServer((_req, res) => res.end());
	await new Promise<void>((resolve) => server!.close(() => resolve()));
	server = null;
	assert.deepEqual(await hookVerdict(deadPort), {
		decision: "deny",
		reason: "approval gate unreachable (bridge down?)",
	});
});

test("hook source compiles as a classic script (no top-level await): Node 22.19 does not detect it", async () => {
	// The staged file is approval-hook-<pid>.js with no package.json beside it.
	// Node 26 retries it as ESM and runs top-level await; Node 22.19 throws
	// "Unexpected reserved word", the hook exits 1 and agy soft-passes the gate.
	const vm = await import("node:vm");
	const source = hookScriptSource({ port: 1, token: "t", deadlineMs: 1000 }).replace(/^#!.*\n/, "");
	assert.doesNotThrow(() => new vm.Script(source), "hook script must be valid CommonJS");
});
