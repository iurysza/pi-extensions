// Fixture loader for the captured agy 1.5.21 native tool frames
// (tests/fixtures/native-frames/*.json, captured with
// scripts/probe-native-frames.mjs). Runs the frames through mapUpdate the way
// the ACP driver does, so tests see the same start/end pair the provider gets.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mapUpdate } from "../../src/acp/events.js";
import type { NativeEndActivity, NativeStartActivity } from "../../src/replay/turn.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "native-frames");

export interface NativePair {
	start: NativeStartActivity & { toolCallId: string };
	end: NativeEndActivity & { toolCallId: string };
	description: string;
}

export function fixtureNames(): string[] {
	return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
}

export function loadPair(name: string): NativePair {
	const raw = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8")) as { description: string; frames: unknown[] };
	const started = mapUpdate(raw.frames[0]);
	const ended = mapUpdate(raw.frames[1]);
	if (started?.kind !== "tool_start") throw new Error(`${name}: first frame is not a tool_start`);
	if (ended?.kind !== "tool_done" && ended?.kind !== "tool_error") throw new Error(`${name}: second frame is not an end`);
	const start = { name: started.name, args: started.args, mcpServer: started.mcpServer, toolCallId: started.toolCallId, frame: started.frame };
	const end: NativePair["end"] =
		ended.kind === "tool_done"
			? { name: started.name, args: started.args, toolCallId: ended.toolCallId, output: ended.output, diff: ended.diff ?? started.diff, mcpServer: ended.mcpServer ?? started.mcpServer, failed: false, frame: ended.frame }
			: { name: started.name, args: started.args, toolCallId: ended.toolCallId, message: ended.message, mcpServer: ended.mcpServer ?? started.mcpServer, failed: true, frame: ended.frame };
	return { start, end, description: raw.description };
}
