// Shape of the bridge entry in an agy mcp_config.json, plus a tolerant reader
// for the user's global file. `agy acp` gets a private home (src/acp/home.ts):
// this module only provides the entry shape and the read used to copy the
// user's own MCP servers into that home. Nothing here writes the global file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Name convention for the bridge's per-pid server entries. */
export function bridgeServerName(pid: number): string {
	return `pi-bridge-${pid}`;
}

export function mcpConfigPath(home: string = os.homedir()): string {
	return path.join(home, ".gemini", "config", "mcp_config.json");
}

export interface BridgeServerEntry {
	disabled: boolean;
	headers: Record<string, string>;
	serverUrl: string;
}

type McpConfig = { mcpServers: Record<string, unknown> };

/** Tolerant read of the global mcp_config.json: strips a UTF-8 BOM and
 *  treats the CLI's fresh-install 0-byte file as no config (issue #11).
 *  Content that is not a JSON object still throws; ENOENT propagates.
 *  A malformed mcpServers value is NOT normalized here - staging wants
 *  strictness; registration normalizes at its own call site. */
export function readGlobalMcpConfig(file: string): McpConfig {
	const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	const parsed = raw.trim() === "" ? { mcpServers: {} } : JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("mcp_config.json is not an object");
	}
	return parsed as McpConfig;
}

/** The canonical mcp_config.json entry shape for a bridge server (the
 *  isolated-home own entry; always enabled). */
export function bridgeServerEntry(entry: {
	port: number;
	token: string;
	tokenHeader: string;
	disabled?: boolean;
}): BridgeServerEntry {
	return {
		disabled: entry.disabled ?? false,
		headers: { [entry.tokenHeader]: entry.token },
		serverUrl: `http://127.0.0.1:${entry.port}/mcp`,
	};
}
