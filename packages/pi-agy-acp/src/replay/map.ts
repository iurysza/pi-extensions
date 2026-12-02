// agy native tool frame -> Pi replay card. Pure, display only: nothing here
// runs a tool, touches a file or reads Pi state. See
// ai-artifacts/specs/2026-12-01-agy-native-tool-replay.md.
//
// agy 1.5.21 exposes six native tools over ACP (captured frames in
// tests/fixtures/native-frames): read_file, write_file, edit_file,
// run_command, search_web, update_steps, plus call_mcp_tool for user MCP
// servers. Searches and listings go through run_command, so they replay as
// `bash` cards. Anything else becomes a neutral `agy` card.

import path from "node:path";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import type { AcpToolFrame } from "../acp/events.js";

/** Pi built-in card names a replay can target (the tidy host owns them). */
export type ReplayBuiltinName = "read" | "bash" | "edit" | "write";
/** The one neutral replay tool this package registers. */
export const AGY_REPLAY_TOOL_NAME = "agy" as const;
export type ReplayToolName = ReplayBuiltinName | typeof AGY_REPLAY_TOOL_NAME;

/** Replay ids carry their own prefix, distinct from bridged Pi tool calls
 *  (which keep agy's callIds) and from `cursor-replay-*`. */
export const AGY_REPLAY_ID_PREFIX = "agy-replay-";
export const isAgyReplayId = (id: string): boolean => id.startsWith(AGY_REPLAY_ID_PREFIX);

export type ReplayJson = string | number | boolean | null | ReplayJson[] | { [key: string]: ReplayJson };

/** What the card shows while the tool runs: Pi tool name plus call args. */
export interface ReplayPlan {
	toolName: ReplayToolName;
	args: Record<string, ReplayJson>;
}

export interface ReplayResult {
	content: Array<{ type: "text"; text: string }>;
	details?: Record<string, unknown>;
	isError: boolean;
	/** Pi stops the loop after a batch whose every result sets this. */
	terminate: boolean;
}

export interface NativeStart {
	name: string;
	args: Record<string, unknown>;
	frame?: AcpToolFrame;
}

export interface NativeEnd {
	status: "completed" | "failed";
	output?: string;
	message?: string;
	diff?: { path: string; oldText?: string; newText: string };
	frame?: AcpToolFrame;
}

/** Tool calls that already have a real Pi card because they went through
 *  the loopback MCP bridge (agy also emits a frame for each). Replay drops
 *  them. The mcpServer tag is unreliable on poll frames, so names count too. */
export function isBridgedNativeCall(name: string, mcpServer: string | undefined): boolean {
	if (mcpServer !== undefined && /^pi-bridge(?:-\d+)?$/.test(mcpServer)) return true;
	return name === "bridge_poll_result" || name === "bridge_tool_info" || name === "bridge_call_tool";
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const rec = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** First arg value under any of these keys (agy capitalizes: Path, CommandLine). */
function arg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const k of keys) {
		const v = str(args[k]);
		if (v !== undefined) return v;
	}
	return undefined;
}

/** Show paths inside the workspace relative to it, like Pi's own cards. */
export function displayPath(p: string, cwd: string): string {
	if (!path.isAbsolute(p)) return p;
	const rel = path.relative(cwd, p);
	return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

const OUTPUT_CAP = 50_000;
const cap = (text: string): string =>
	text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n[output truncated, ${text.length - OUTPUT_CAP} more characters]` : text;

/** run_command output: strip agy's "Created At / Command output:" header. */
function commandOutput(text: string): string {
	const marker = "Command output:\n";
	const at = text.indexOf(marker);
	const body = at >= 0 ? text.slice(at + marker.length) : text;
	return body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
}

interface RawCommandOutput {
	output: string;
	exitCode?: number;
}

function rawCommand(end: NativeEnd): RawCommandOutput {
	const raw = end.frame?.rawOutput;
	if (typeof raw === "object" && raw !== null) {
		const r = raw as Record<string, unknown>;
		const exit = typeof r.exit_code === "number" ? r.exit_code : undefined;
		return { output: commandOutput(str(r.output) ?? end.output ?? ""), exitCode: exit };
	}
	const text = commandOutput(typeof raw === "string" ? raw : (end.output ?? ""));
	const m = /Command exited with code (-?\d+)/.exec(typeof raw === "string" ? raw : (end.output ?? ""));
	return { output: text, exitCode: m ? Number(m[1]) : undefined };
}

/** read_file text: "Showing lines a-b of n" header plus "N: " prefixed lines. */
function readBody(text: string): { text: string; from: number; to: number; total: number } | undefined {
	const m = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(text);
	if (!m) return undefined;
	const body = text.slice(m[0].length);
	const lines = body.split("\n");
	if (!lines.every((l) => /^\d+: ?/.test(l) || l.length === 0 || l === "(no newline at end of file)")) return undefined;
	const clean = lines
		.filter((l) => l !== "(no newline at end of file)")
		.map((l) => l.replace(/^\d+: ?/, ""))
		.join("\n");
	return { text: clean, from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) };
}

function neutralPlan(title: string, summary: string): ReplayPlan {
	return { toolName: AGY_REPLAY_TOOL_NAME, args: { activityTitle: title, activitySummary: summary } };
}

const oneLine = (s: string, max = 160): string => {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function readArgs(p: string, args: Record<string, unknown>): Record<string, ReplayJson> {
	const out: Record<string, ReplayJson> = { path: p };
	const from = Number(args.StartLine ?? args.startLine);
	const to = Number(args.EndLine ?? args.endLine);
	if (Number.isInteger(from) && from > 1) out.offset = from;
	if (Number.isInteger(from) && Number.isInteger(to) && to >= from) out.limit = to - from + 1;
	return out;
}

/** Decide the card for a started native call. `builtins` lists the Pi
 *  built-in cards a host currently owns. It is empty when none does:
 *  everything then replays as `agy` cards, because a built-in replay id
 *  would otherwise reach the REAL tool. */
export function planReplay(start: NativeStart, cwd: string, builtins: ReadonlySet<ReplayBuiltinName>): ReplayPlan {
	const { name, args, frame } = start;
	{
		const p = arg(args, "Path", "path", "AbsolutePath", "file_path");
		switch (name) {
			case "read_file":
			case "view_file":
				if (p && builtins.has("read")) return { toolName: "read", args: readArgs(displayPath(p, cwd), args) };
				break;
			case "write_file":
			case "write_to_file":
			case "create_file": {
				const content = typeof args.Content === "string" ? args.Content : typeof args.content === "string" ? args.content : undefined;
				if (p && content !== undefined && builtins.has("write")) return { toolName: "write", args: { path: displayPath(p, cwd), content } };
				break;
			}
			case "edit_file": {
				const target = typeof args.Target === "string" ? args.Target : undefined;
				const replacement = typeof args.Replacement === "string" ? args.Replacement : undefined;
				if (p && target !== undefined && replacement !== undefined && builtins.has("edit")) {
					return { toolName: "edit", args: { path: displayPath(p, cwd), edits: [{ oldText: target, newText: replacement }] } };
				}
				break;
			}
			case "run_command": {
				const command = arg(args, "CommandLine", "command_line", "command");
				if (command && builtins.has("bash")) return { toolName: "bash", args: { command } };
				break;
			}
		}
	}
	switch (name) {
		case "search_web":
			return neutralPlan("web search", oneLine(arg(args, "query", "Query") ?? frame?.title ?? "web search"));
		case "update_steps": {
			const steps = Array.isArray(args.steps) ? args.steps : [];
			return neutralPlan("todos", `${steps.length} ${steps.length === 1 ? "step" : "steps"}`);
		}
		case "call_mcp_tool": {
			const server = arg(args, "ServerName") ?? "mcp";
			const tool = arg(args, "ToolName") ?? "tool";
			return neutralPlan("mcp", oneLine(`${server}: ${tool}`));
		}
		default: {
			const target = frame?.title ?? arg(args, "Path", "path", "CommandLine", "query") ?? "";
			return neutralPlan(name, oneLine(target));
		}
	}
}

function textResult(text: string, isError: boolean, terminate: boolean, details?: Record<string, unknown>): ReplayResult {
	return { content: [{ type: "text", text }], ...(details ? { details } : {}), isError, terminate };
}

/** The result a replay card shows once the native call finished. */
export function resultFor(plan: ReplayPlan, start: NativeStart, end: NativeEnd, cwd: string, terminate = false): ReplayResult {
	const failed = end.status === "failed";
	const failure = end.message ?? end.output ?? "tool failed";
	if (plan.toolName === "read") {
		if (failed) return textResult(cap(failure), true, terminate);
		const body = readBody(end.output ?? "");
		if (!body) return textResult(cap(end.output ?? "(no output)"), false, terminate);
		const partial = body.from > 1 || body.to < body.total;
		const note = partial && body.to < body.total ? `\n\n[Showing lines ${body.from}-${body.to} of ${body.total}. Use offset=${body.to + 1} to continue.]` : "";
		return textResult(cap(body.text) + note, false, terminate);
	}
	if (plan.toolName === "bash") {
		const { output, exitCode } = rawCommand(end);
		if (failed) return textResult(cap(failure), true, terminate);
		const text = output.length > 0 ? output : "(no output)";
		if (exitCode !== undefined && exitCode !== 0) {
			return textResult(`${cap(text)}\n\nCommand exited with code ${exitCode}`, true, terminate);
		}
		return textResult(cap(text), false, terminate);
	}
	if (plan.toolName === "write") {
		const p = String(plan.args.path ?? "");
		if (failed) return textResult(cap(failure), true, terminate);
		const bytes = Buffer.byteLength(String(plan.args.content ?? ""), "utf8");
		return textResult(`Successfully wrote ${bytes} bytes to ${p}`, false, terminate);
	}
	if (plan.toolName === "edit") {
		const p = String(plan.args.path ?? "");
		if (failed) return textResult(cap(failure), true, terminate);
		const edits = Array.isArray(plan.args.edits) ? (plan.args.edits as Array<Record<string, string>>) : [];
		// Prefer agy's own full-file diff; the Target/Replacement pair is the
		// truthful fallback when a frame carries none.
		const old = end.diff?.oldText ?? edits[0]?.oldText ?? "";
		const next = end.diff ? end.diff.newText : (edits[0]?.newText ?? "");
		const gen = old === next ? { diff: "", firstChangedLine: undefined } : generateDiffString(old, next);
		return textResult(`Successfully replaced ${edits.length} block(s) in ${p}.`, false, terminate, {
			diff: gen.diff,
			...(gen.firstChangedLine !== undefined ? { firstChangedLine: gen.firstChangedLine } : {}),
		});
	}
	return neutralResult(plan, start, end, terminate);
}

function neutralResult(plan: ReplayPlan, start: NativeStart, end: NativeEnd, terminate: boolean): ReplayResult {
	const failed = end.status === "failed";
	const title = String(plan.args.activityTitle ?? "activity");
	let summary = String(plan.args.activitySummary ?? "");
	let expanded = end.output ?? "";
	let diff: string | undefined;
	let linesAdded: number | undefined;
	let linesRemoved: number | undefined;
	if (start.name === "update_steps") {
		const steps = Array.isArray(start.args.steps) ? start.args.steps : [];
		expanded = steps
			.map((s) => {
				const r = rec(s);
				const done = r.status === "completed" || r.status === "done";
				return `${done ? "[x]" : "[ ]"} ${str(r.title) ?? "step"}`;
			})
			.join("\n");
	}
	if (end.diff) {
		const old = end.diff.oldText ?? "";
		if (old !== end.diff.newText) {
			const gen = generateDiffString(old, end.diff.newText);
			diff = gen.diff;
			for (const l of gen.diff.split("\n")) {
				if (l.startsWith("+")) linesAdded = (linesAdded ?? 0) + 1;
				else if (l.startsWith("-")) linesRemoved = (linesRemoved ?? 0) + 1;
			}
		}
	}
	if (failed) {
		const msg = oneLine(end.message ?? end.output ?? "failed");
		summary = msg;
		expanded = end.message ?? end.output ?? "failed";
	}
	const text = failed ? `Error: ${oneLine(end.message ?? end.output ?? "failed", 2000)}` : cap(expanded || summary || title);
	return textResult(text, failed, terminate, {
		variant: "activity",
		sourceToolName: start.name,
		title,
		summary,
		expandedText: cap(expanded),
		...(diff ? { diff, diffString: diff } : {}),
		...(linesAdded !== undefined ? { linesAdded } : {}),
		...(linesRemoved !== undefined ? { linesRemoved } : {}),
	});
}

/** Result for a card that has no end frame yet. Never an error: nothing
 *  failed. `background` is a call that is still running when Pi needs the
 *  message to end (a bridge park, or a held card): the real result follows in
 *  a later card. Otherwise agy ended its turn without ever reporting one. */
export function unfinishedResult(plan: ReplayPlan, terminate: boolean, background = false): ReplayResult {
	const text = background
		? "(still running in the background when this message ended; a later card shows its result if it finishes)"
		: "(agy did not report a result for this tool call)";
	if (plan.toolName === "agy") {
		return textResult(text, false, terminate, {
			variant: "activity",
			sourceToolName: background ? "running" : "unfinished",
			title: String(plan.args.activityTitle ?? "activity"),
			summary: background ? "still running" : "no result reported",
			expandedText: text,
		});
	}
	return textResult(text, false, terminate);
}
