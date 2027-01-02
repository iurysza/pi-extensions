import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import {
	BLOCKED_NATIVE_TOOLS_GROUP,
	BLOCKED_NATIVE_TOOLS_MATCHER,
	NATIVE_EDIT_TOOLS,
	NATIVE_WRITE_TOOLS,
	agyHomeStagingDir,
	extraBlockedNativeToolsForPi,
	removeStagedAgyHome,
	stageAgyHome,
	sweepStagedAgyHomes,
} from "../src/acp/home.js";
import { sweepStaleBridgeDirs } from "../src/mcp-server.js";

const fixtureRoots: string[] = [];
afterEach(() => {
	for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-home-test-"));
	fixtureRoots.push(root);
	const geminiHome = path.join(root, ".gemini");
	fs.mkdirSync(path.join(geminiHome, "config", "skills", "foo"), { recursive: true });
	fs.mkdirSync(path.join(geminiHome, "config", "agents"), { recursive: true });
	fs.mkdirSync(path.join(geminiHome, "antigravity-cli"), { recursive: true });
	fs.writeFileSync(path.join(geminiHome, "antigravity-cli", "settings.json"), '{"queuedMessages":"send-immediately"}\n');
	fs.writeFileSync(path.join(geminiHome, "GEMINI.md"), "shared instructions\n");
	fs.writeFileSync(path.join(geminiHome, "config", "AGENTS.md"), "# Global agy rules\n");
	fs.writeFileSync(path.join(geminiHome, "config", "skills", "foo", "SKILL.md"), "---\nname: foo\ndescription: bar\n---\n");
	fs.writeFileSync(path.join(geminiHome, "config", "agents", "coder.md"), "# custom coder\n");
	return { root, geminiHome, parentDir: path.join(root, "staging") };
}

test("ACP blank-slate home links only antigravity-cli and does not inherit global rules, skills, agents, MCPs, or hooks", () => {
	const { geminiHome, parentDir } = fixture();
	fs.writeFileSync(
		path.join(geminiHome, "config", "mcp_config.json"),
		JSON.stringify({
			mcpServers: {
				"pi-bridge": { serverUrl: "http://127.0.0.1:1/mcp" },
				foreign: { serverUrl: "https://example.test/mcp", headers: { authorization: "secret" } },
			},
		}),
	);
	fs.writeFileSync(
		path.join(geminiHome, "config", "hooks.json"),
		JSON.stringify({ "moshi-hook": { enabled: true, Stop: [{ type: "command", command: "true", timeout: 5 }] } }),
	);

	const staged = stageAgyHome({ geminiHome, parentDir });
	const config = JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8")) as {
		mcpServers: Record<string, unknown>;
	};
	assert.deepEqual(config, { mcpServers: {} });
	assert.equal(fs.statSync(path.join(staged, "config", "mcp_config.json")).mode & 0o777, 0o600);
	assert.equal(fs.readFileSync(path.join(staged, "antigravity-cli", "settings.json"), "utf8"), '{"queuedMessages":"send-immediately"}\n');

	// None of ~/.gemini/config's standalone customizations leak into Pi-hosted agy acp.
	assert.equal(fs.existsSync(path.join(staged, "GEMINI.md")), false);
	assert.equal(fs.existsSync(path.join(staged, "config", "AGENTS.md")), false);
	assert.equal(fs.existsSync(path.join(staged, "config", "skills")), false);
	assert.equal(fs.existsSync(path.join(staged, "config", "agents")), false);

	const hooks = JSON.parse(fs.readFileSync(path.join(staged, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
	assert.deepEqual(Object.keys(hooks), [BLOCKED_NATIVE_TOOLS_GROUP]);

	removeStagedAgyHome(staged);
	assert.equal(fs.existsSync(staged), false);
	assert.equal(fs.readFileSync(path.join(geminiHome, "antigravity-cli", "settings.json"), "utf8"), '{"queuedMessages":"send-immediately"}\n');
});

test("ACP blank-slate home tolerates malformed or missing global mcp_config.json since it is not inherited", () => {
	const { geminiHome, parentDir } = fixture();
	fs.writeFileSync(path.join(geminiHome, "config", "mcp_config.json"), "not json");
	const staged = stageAgyHome({ geminiHome, parentDir });
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8")), { mcpServers: {} });
	removeStagedAgyHome(staged);
});

test("stale staging dirs are swept even when no MCP server starts", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-home-sweep-"));
	try {
		const stale = path.join(root, "agy-mcp-4194303", "acp-home-stale");
		const live = path.join(root, `agy-mcp-${process.pid}`, "acp-home-live");
		fs.mkdirSync(stale, { recursive: true });
		fs.mkdirSync(live, { recursive: true });
		sweepStaleBridgeDirs(root, (pid) => pid === process.pid);
		assert.equal(fs.existsSync(stale), false);
		assert.equal(fs.existsSync(live), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("native staging is independent from MCP server teardown", () => {
	assert.equal(path.basename(agyHomeStagingDir()), "acp-homes");
	assert.equal(agyHomeStagingDir().includes(`agy-mcp-${process.pid}`), false);
});

test("stale native homes are swept by owning pid", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-home-pid-sweep-"));
	try {
		const stale = path.join(root, "acp-home-4194303-stale");
		const live = path.join(root, `acp-home-${process.pid}-live`);
		fs.mkdirSync(stale);
		fs.mkdirSync(live);
		sweepStagedAgyHomes(root, (pid) => pid === process.pid);
		assert.equal(fs.existsSync(stale), false);
		assert.equal(fs.existsSync(live), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("stale home sweep removes dead owners and keeps this process's home", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-dual-sweep-"));
	try {
		const names = [
			"acp-home-4194303-stale",
			`acp-home-${process.pid}-live`,
			"agy-home-4194304-unrelated",
		];
		for (const name of names) fs.mkdirSync(path.join(root, name));
		sweepStagedAgyHomes(root, (pid) => pid === process.pid);
		assert.equal(fs.existsSync(path.join(root, "acp-home-4194303-stale")), false);
		assert.equal(fs.existsSync(path.join(root, `acp-home-${process.pid}-live`)), true);
		// Only our own prefix is ours to sweep.
		assert.equal(fs.existsSync(path.join(root, "agy-home-4194304-unrelated")), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("home removal refuses non-staged basenames", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-guard-"));
	try {
		const foreign = path.join(root, "not-a-home");
		fs.mkdirSync(foreign);
		removeStagedAgyHome(foreign);
		assert.equal(fs.existsSync(foreign), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("ACP blank-slate home installs blocked-tools PreToolUse hook that denies incompatible native tools", () => {
	const { geminiHome, parentDir } = fixture();
	const staged = stageAgyHome({ geminiHome, parentDir });
	const hooks = JSON.parse(fs.readFileSync(path.join(staged, "config", "hooks.json"), "utf8")) as Record<
		string,
		{ enabled?: boolean; PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> }
	>;
	const guard = hooks[BLOCKED_NATIVE_TOOLS_GROUP];
	assert.equal(guard?.enabled, true);
	assert.equal(guard?.PreToolUse?.[0]?.matcher, BLOCKED_NATIVE_TOOLS_MATCHER);

	const scriptPath = path.join(staged, "config", "pi-blocked-tools-hook.js");
	assert.equal(fs.existsSync(scriptPath), true);

	const runHook = (name: string) =>
		JSON.parse(
			execFileSync(process.execPath, [scriptPath], {
				input: JSON.stringify({ toolCall: { name, args: {} } }),
				encoding: "utf8",
			}),
		) as { decision: string; reason: string };

	const ask = runHook("ask_question");
	assert.equal(ask.decision, "deny");
	assert.match(ask.reason, /ask_user/);

	const sub = runHook("invoke_subagent");
	assert.equal(sub.decision, "deny");
	assert.match(sub.reason, /Agent or SubagentWorkflow/);

	const sched = runHook("schedule");
	assert.equal(sched.decision, "deny");
	assert.match(sched.reason, /background wake-ups/);
});

test("normal sessions (edit & write active): native edit_file and write_file remain allowed", () => {
	const { geminiHome, parentDir } = fixture();
	const extra = extraBlockedNativeToolsForPi(["read", "bash", "edit", "write", "grep", "find", "ls"]);
	assert.deepEqual(extra, []);

	const staged = stageAgyHome({ geminiHome, parentDir, extraBlockedTools: extra });
	const hooks = JSON.parse(fs.readFileSync(path.join(staged, "config", "hooks.json"), "utf8")) as Record<
		string,
		{ enabled?: boolean; PreToolUse?: Array<{ matcher?: string }> }
	>;
	const matcher = hooks[BLOCKED_NATIVE_TOOLS_GROUP]?.PreToolUse?.[0]?.matcher ?? "";
	assert.equal(matcher, BLOCKED_NATIVE_TOOLS_MATCHER);
	const matchedTools = new Set(matcher.split("|"));
	for (const tool of [...NATIVE_EDIT_TOOLS, ...NATIVE_WRITE_TOOLS, "read_file", "run_command"]) {
		assert.equal(matchedTools.has(tool), false, `${tool} must remain allowed in normal sessions`);
	}
});

test("read-only / Lead sessions (edit & write excluded): native edit_file/write_file are blocked while read_file and run_command remain allowed", () => {
	const { geminiHome, parentDir } = fixture();
	const extra = extraBlockedNativeToolsForPi(["read", "bash", "grep", "find", "ls"]);
	assert.deepEqual(extra, [...NATIVE_EDIT_TOOLS, ...NATIVE_WRITE_TOOLS]);

	const staged = stageAgyHome({ geminiHome, parentDir, extraBlockedTools: extra });
	const hooks = JSON.parse(fs.readFileSync(path.join(staged, "config", "hooks.json"), "utf8")) as Record<
		string,
		{ enabled?: boolean; PreToolUse?: Array<{ matcher?: string }> }
	>;
	const matcher = hooks[BLOCKED_NATIVE_TOOLS_GROUP]?.PreToolUse?.[0]?.matcher ?? "";
	const matchedTools = new Set(matcher.split("|"));

	for (const tool of [...NATIVE_EDIT_TOOLS, ...NATIVE_WRITE_TOOLS]) {
		assert.equal(matchedTools.has(tool), true, `${tool} must be matched by PreToolUse hook when excluded`);
	}
	assert.equal(matchedTools.has("read_file"), false, "read_file must remain allowed");
	assert.equal(matchedTools.has("run_command"), false, "run_command must remain allowed");

	const scriptPath = path.join(staged, "config", "pi-blocked-tools-hook.js");
	const runHook = (name: string) =>
		JSON.parse(
			execFileSync(process.execPath, [scriptPath], {
				input: JSON.stringify({ toolCall: { name, args: {} } }),
				encoding: "utf8",
			}),
		) as { decision: string; reason: string };

	const edit = runHook("edit_file");
	assert.equal(edit.decision, "deny");
	assert.match(edit.reason, /read-only|edit tools are excluded/i);

	const write = runHook("write_file");
	assert.equal(write.decision, "deny");
	assert.match(write.reason, /read-only|write tools are excluded/i);

	// Partial exclusions map independently.
	assert.deepEqual(extraBlockedNativeToolsForPi(["read", "bash", "edit"]), [...NATIVE_WRITE_TOOLS]);
	assert.deepEqual(extraBlockedNativeToolsForPi(["read", "bash", "write"]), [...NATIVE_EDIT_TOOLS]);
});
