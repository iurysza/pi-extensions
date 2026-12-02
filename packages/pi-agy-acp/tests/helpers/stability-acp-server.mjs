// Prompt-scripted fake ACP server for the stability tests. One process serves
// many turns. The prompt text selects the behaviour, so a single server can be
// driven through reconnect, cancel, permission and streaming cases:
//
//   echo           one chunk "pid=<pid>", end_turn
//   ts:<n>:<ms>    <n> chunks, <ms> apart, each "<Date.now()>"; non-JSON noise
//                  lines are interleaved on stdout; end_turn
//   die            chunk "C1", then SIGKILL itself (crash mid-turn)
//   hang           chunk "C1", then nothing until session/cancel
//   hang-deaf      chunk "C1", then nothing; session/cancel is ignored
//   tool:<ms>      a native tool_call, silence for <ms>, tool_call_update
//                  completed, chunk "tool-done", end_turn
//   perm           session/request_permission, waits for the answer, then
//                  chunk "answer=<optionId|outcome>", end_turn
//
// Env: STAB_LOG (jsonl of every client message with the server pid),
//      STAB_LOAD=ok|fail (session/load result for ids this process never saw),
//      STAB_IGNORE_EOF=1 (keep running after stdin closes; ignores SIGTERM too),
//      STAB_CHILD_FILE=<path> (start a native command in its OWN process group,
//      write its pid there; like real agy, SIGTERM and stdin EOF stop it and exit,
//      SIGKILL cannot, so the command is orphaned).
//
// session/load of a known id replays nothing; real agy replays history before
// the response, which the driver suppresses and other tests already cover.

import fs from "node:fs";
import readline from "node:readline";

const logPath = process.env.STAB_LOG || null;
const loadMode = process.env.STAB_LOAD || "ok";
const known = new Set();
let sessionSeq = 0;
let pending = null; // { id, sessionId }
let permWaiting = null;

if (process.env.STAB_IGNORE_EOF === "1") {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
}

if (process.env.STAB_CHILD_FILE) {
	const { spawn } = await import("node:child_process");
	const cmd = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
	cmd.unref();
	fs.writeFileSync(process.env.STAB_CHILD_FILE, String(cmd.pid));
	const reap = () => {
		try {
			process.kill(-cmd.pid, "SIGKILL");
		} catch {
			/* gone */
		}
		process.exit(0);
	};
	process.on("SIGTERM", reap);
	process.stdin.on("end", reap);
}

function log(obj) {
	if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...obj }) + "\n");
}
function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\n");
}
function chunk(sessionId, text) {
	send({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
	});
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	log({ method: msg.method, id: msg.id, sessionId: msg.params?.sessionId });
	void handle(msg).catch((e) => log({ error: String(e) }));
});

async function handle(msg) {
	const { id, method, params } = msg;
	if (method === undefined) {
		// Client answer to our request_permission.
		if (permWaiting && id === permWaiting.id) {
			const w = permWaiting;
			permWaiting = null;
			const o = msg.result?.outcome;
			chunk(w.sessionId, `answer=${o?.optionId ?? o?.outcome}`);
			send({ jsonrpc: "2.0", id: w.promptId, result: { stopReason: "end_turn" } });
			pending = null;
		}
		return;
	}
	switch (method) {
		case "initialize":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
					authMethods: [],
					agentInfo: { name: "stability-fake", title: "Stability fake", version: "stab-1" },
				},
			});
			return;
		case "session/new": {
			const sessionId = `s-${process.pid}-${++sessionSeq}`;
			known.add(sessionId);
			send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: [] } });
			return;
		}
		case "session/load": {
			if (!known.has(params.sessionId) && loadMode === "fail") {
				send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown session" } });
				return;
			}
			known.add(params.sessionId);
			send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
			return;
		}
		case "session/set_config_option":
			send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
			return;
		case "session/cancel":
			permWaiting = null;
			if (pending && !pending.deaf) {
				send({ jsonrpc: "2.0", id: pending.id, result: { stopReason: "cancelled" } });
				pending = null;
			}
			return;
		case "session/prompt":
			await prompt(id, params);
			return;
		default:
			if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } });
	}
}

async function prompt(id, params) {
	const sessionId = params.sessionId;
	const text = params.prompt.map((b) => b.text ?? "").join(" ");
	if (text.startsWith("echo")) {
		chunk(sessionId, `pid=${process.pid}`);
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
	} else if (text.startsWith("ts:")) {
		const [, n, ms] = text.split(":").map((x) => x.trim());
		for (let i = 0; i < Number(n); i++) {
			// Non-JSON stdout noise between frames must never break the stream.
			process.stdout.write("Opening in existing browser session.\n");
			process.stdout.write("WARN: not a json-rpc frame\n");
			chunk(sessionId, `${Date.now()}|`);
			await sleep(Number(ms));
		}
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
	} else if (text.startsWith("tool:")) {
		const ms = Number(text.split(":")[1]);
		const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
		update({ sessionUpdate: "tool_call", toolCallId: "n1", title: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep" } });
		await sleep(ms);
		update({ sessionUpdate: "tool_call_update", toolCallId: "n1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] });
		chunk(sessionId, "tool-done");
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
	} else if (text.startsWith("die")) {
		chunk(sessionId, "C1");
		await sleep(30);
		process.kill(process.pid, "SIGKILL");
	} else if (text.startsWith("hang")) {
		pending = { id, sessionId, deaf: text.startsWith("hang-deaf") };
		chunk(sessionId, "C1");
	} else if (text.startsWith("perm")) {
		pending = { id, sessionId };
		permWaiting = { id: 900, sessionId, promptId: id };
		send({
			jsonrpc: "2.0",
			id: 900,
			method: "session/request_permission",
			params: {
				sessionId,
				toolCall: { toolCallId: "t1", kind: "edit", status: "pending", title: "Run create_file?" },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "deny", name: "Deny", kind: "reject_once" },
				],
			},
		});
	} else {
		chunk(sessionId, "unknown");
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
	}
}
