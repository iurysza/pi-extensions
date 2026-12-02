// Live probe: capture agy's own native tool frames over ACP, for replay fixtures.
// Gated: AGY_ACP_LIVE=1 (spends a little quota). Natives only, no MCP bridge.
//
//   AGY_ACP_LIVE=1 npx tsx scripts/probe-native-frames.mjs <outFile.jsonl> [promptKey ...]
//
// Writes one JSON line per session/update frame, tagged with the prompt key.
// A scratch workspace is created in a temp dir; nothing outside it is touched.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/acp/connection.js";
import { startMcpServer, TOKEN_HEADER } from "../src/mcp-server.js";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}
const [out, ...only] = process.argv.slice(2);
if (!out) {
	console.error("usage: probe-native-frames.mjs <outFile.jsonl> [promptKey ...]");
	process.exit(1);
}
const bin = process.env.AGY_BIN || "agy";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-probe-"));
fs.writeFileSync(path.join(work, "notes.txt"), "alpha line one\nsecond line\nthird line with alpha\n");
fs.mkdirSync(path.join(work, "sub"));
fs.writeFileSync(path.join(work, "sub", "util.py"), "def add(a, b):\n    return a + b\n");

const PROMPTS = {
	read: "Use your file read tool to read notes.txt in the current directory and tell me the first line. Do not use the shell.",
	edit: "Use your file edit tool to replace the first occurrence of 'alpha' with 'beta' in notes.txt. Do not use the shell.",
	write: "Use your file write tool to create hello.txt in the current directory containing exactly: hi there",
	shell: "Use your shell command tool to run: echo probe-ok && ls",
	shellfail: "Use your shell command tool to run: ls /definitely/not/here",
	grep: "Use your grep/search tool to search the current directory for the word 'beta' and report the files.",
	find: "Use your file-finding tool to find all .py files in the current directory tree.",
	list: "Use your directory listing tool to list the files in the current directory.",
	web: "Use your web fetch tool to fetch https://example.com and tell me the page title.",
	websearch: "Use your web search tool to search for: antigravity cli",
	grepnative: "Call your grep_search tool (not run_command) with pattern 'beta' on the current directory.",
	findnative: "Call your find_by_name tool (not run_command) with pattern '*.py' in the current directory.",
	listnative: "Call your list_dir tool (not run_command) on the current directory.",
	viewnative: "Call your view_file tool on notes.txt in the current directory, then call it on the directory itself.",
	readmissing: "Call your read_file tool on missing-file.txt in the current directory (it does not exist) and report what happened.",
	urlnative: "Call your read_url_content tool (not run_command) on https://example.com and tell me the page title.",
	multiedit: "Use your edit tool to make two separate edits in notes.txt: replace 'second line' with 'line two' and replace 'third line' with 'line three'. Then call your multi-edit tool if you have one.",
	parallel: "In a single step, call read_file on notes.txt and list_dir on the current directory at the same time (parallel tool calls).",
	todo: "Use your todo or task-list tool to record a three item todo list for cleaning a kitchen.",
};
PROMPTS.browser = "Use your browser MCP tool to navigate to https://example.com and tell me the page heading.";
PROMPTS.bridge = "Call the bridge_echo tool once with text 'ping' and report its reply.";
const keys = only.length ? only : Object.keys(PROMPTS);

// Optional loopback MCP bridge (one echo tool) so a bridged call's frames get captured too.
const bridge = await startMcpServer({
	listTools: () => [{ name: "bridge_echo", description: "Echo text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
	onToolCall: async (_callId, _name, args) => ({ content: [{ type: "text", text: `echo: ${args?.text ?? ""}` }], isError: false }),
});
const mcpServers = () =>
	bridge.ok && bridge.handle && only.includes("bridge")
		? [{ name: "pi-bridge", type: "http", url: `http://127.0.0.1:${bridge.handle.port}/mcp`, headers: [{ name: TOKEN_HEADER, value: bridge.handle.token }] }]
		: [];

const raw = fs.createWriteStream(out, { flags: "w" });
let key = "";
const log = (obj) => raw.write(JSON.stringify({ key, ...obj }) + "\n");

const conn = new AcpConnection({
	bin,
	binArgs: ["acp"],
	isolateHome: true,
	cwd: work,
	mcpServers,
	log: (msg, data) => console.error(`[acp] ${msg}${data !== undefined ? " " + JSON.stringify(data) : ""}`),
	permissions: () => "auto",
	onUpdate: (_sessionId, update) => log({ t: "update", update }),
	onExit: (info) => console.error(`[acp] exited: ${JSON.stringify(info)}`),
});
await conn.start();
console.error(`[probe] server: ${conn.serverVersion()} workspace: ${work}`);
const info = await conn.newSession(work);
for (const k of keys) {
	key = k;
	const prompt = PROMPTS[k];
	if (!prompt) continue;
	log({ t: "prompt", text: prompt });
	const started = Date.now();
	try {
		const result = await conn.request("session/prompt", { sessionId: info.sessionId, prompt: [{ type: "text", text: prompt }] }, 180_000);
		log({ t: "result", ms: Date.now() - started, result });
		console.error(`[probe] ${k}: ${JSON.stringify(result)} ${Date.now() - started}ms`);
	} catch (err) {
		log({ t: "error", message: String(err) });
		console.error(`[probe] ${k} failed: ${err}`);
	}
}
await conn.closeSession(info.sessionId).catch(() => {});
conn.kill();
await bridge.handle?.close();
raw.end();
console.error(`[probe] frames: ${out}  workspace: ${work}`);
process.exit(0);
