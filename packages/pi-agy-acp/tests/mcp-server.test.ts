// Tests for the decoupled MCP bridge server: the provider owns the tool
// catalog and the round-trip; the server only ferries list/call.

import { test, afterEach } from "vitest";
import assert from "node:assert/strict";
import type { McpServerHandle, McpBridgeDeps } from "../src/mcp-server.js";
import { bridgeMcpConfigExists, startMcpServer, TOKEN_HEADER } from "../src/mcp-server.js";

let handle: McpServerHandle | null = null;

afterEach(async () => {
	await handle?.close();
	handle = null;
});

/** One JSON-RPC round-trip over the real HTTP surface agy uses. */
async function rpc<T>(server: McpServerHandle, method: string, params: object): Promise<T> {
	const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			// The transport requires the MCP accept pair (fetch's default */* gets a 406).
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: server.token,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	assert.equal(res.status, 200);
	// The JSON-RPC response rides an SSE data: line.
	const dataLine = (await res.text()).split("\n").find((l) => l.startsWith("data:"));
	assert.ok(dataLine, "expected an SSE data line");
	return (JSON.parse(dataLine.slice(5)) as { result: T }).result;
}

function fakeDeps(overrides: Partial<McpBridgeDeps> = {}): McpBridgeDeps {
	return {
		listTools: () => [
			{ name: "mem_search", description: "search memory", inputSchema: { type: "object", properties: {} } },
		],
		onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
		...overrides,
	};
}

test("mcp-server: starts without pi, writes bridge config, cleans up on close", async () => {
	assert.equal(bridgeMcpConfigExists(), false, "no config before a server runs in this pid");
	const r = await startMcpServer(fakeDeps());
	assert.equal(r.ok, true);
	handle = r.handle!;
	assert.ok(r.port && r.port > 0);
	// ACP engines read the token off the handle to build mcpServers headers[];
	// the server rejects any request without it (403 path covered by the HTTP
	// test below).
	assert.equal(typeof handle.token, "string");
	assert.ok(handle.token.length > 0);
	assert.equal(bridgeMcpConfigExists(), true);
	await handle.close();
	handle = null;
	assert.equal(bridgeMcpConfigExists(), false);
});

test("mcp-server: listTools is consulted per request (dynamic catalog)", async () => {
	let names = ["first"];
	const r = await startMcpServer(
		fakeDeps({ listTools: () => names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) }),
	);
	handle = r.handle!;
	const list = async () =>
		(await rpc<{ tools: Array<{ name: string }> }>(handle!, "tools/list", {})).tools.map((t) => t.name);
	assert.deepEqual(await list(), ["first"]);
	names = ["second", "third"];
	assert.deepEqual(await list(), ["second", "third"], "a catalog change is visible without a restart");
});

test("mcp-server: onToolCall rejection surfaces as an isError result upstream", async () => {
	const r = await startMcpServer(
		fakeDeps({
			onToolCall: async () => {
				throw new Error("no active antigravity turn");
			},
		}),
	);
	handle = r.handle!;
	const result = await rpc<{ isError?: boolean; content: Array<{ text?: string }> }>(handle, "tools/call", {
		name: "mem_search",
		arguments: {},
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /no active antigravity turn/);
});

test("mcp-server: 403s requests without or with a wrong x-bridge-token", async () => {
	const r = await startMcpServer(fakeDeps());
	handle = r.handle!;
	assert.equal(r.ok, true);
	const url = `http://127.0.0.1:${handle.port}/mcp`;
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
	const post = (headers: Record<string, string>) =>
		fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
	// No header at all.
	assert.equal((await post({})).status, 403);
	// Wrong token, different length (timingSafeEqual would throw without the
	// length precheck).
	assert.equal((await post({ [TOKEN_HEADER]: "short" })).status, 403);
	// Wrong token, SAME length: exercises the constant-time compare path.
	const sameLen = "x".repeat(handle.token.length);
	assert.equal((await post({ [TOKEN_HEADER]: sameLen })).status, 403);
	// Correct token passes the gate and answers the RPC.
	const listed = await rpc<{ tools: Array<{ name: string }> }>(handle, "tools/list", {});
	assert.deepEqual(listed.tools.map((t) => t.name), ["mem_search"]);
});
