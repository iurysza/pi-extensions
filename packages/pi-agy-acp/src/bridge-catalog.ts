import type { BridgeTools } from "./config.js";
import { POLL_TOOL_NAME } from "./provider.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "./skills.js";

export interface BridgeToolInfo {
	name: string;
	description?: string;
	parameters?: object;
	// Pi 1.x carries the full source identity: core builtins and builtin
	// extensions share source "builtin"; only path distinguishes them.
	sourceInfo?: { source?: string; path?: string };
}

export const TOOL_INFO_TOOL_NAME = "bridge_tool_info";
export const CALL_TOOL_NAME = "bridge_call_tool";
const MAX_DESC_NAMES_CHARS = 4000;
const MAX_INFO_TOOLS_PER_CALL = 20;

/** Pi's seven built-in default tools; only these stay always-loaded when active. */
const PI_DEFAULT_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
/** Pi's builtin codemode tool: runs scripts pi-side with pi's tools injected. */
export const CODEMODE_TOOL_NAME = "codemode";
/** Pi 1.x builtin extensions whose tools run pi-side (agy has no native
 *  twin), so they bridge through the proxied info/call pair. */
const PI_BUILTIN_MCP_PATHS = new Set(["builtin:mcp", "builtin:tool-search"]);

function isBuiltinMcp(tool: BridgeToolInfo): boolean {
	const info = tool.sourceInfo;
	return info?.source === "builtin" && PI_BUILTIN_MCP_PATHS.has(info.path ?? "");
}

/** Core builtins (builtin:read, builtin:powershell, builtin:codemode, ...):
 *  the native-execution concern of the engine carve-outs applies to these
 *  only; builtin MCP/discovery tools are not core builtins for filtering. */
function isCoreBuiltin(tool: BridgeToolInfo): boolean {
	return tool.sourceInfo?.source === "builtin" && !isBuiltinMcp(tool);
}

const BRIDGE_INTERNAL_TOOLS = new Set([
	// Delegation tool from another package: agy must not call itself back.
	"AskAntigravity",
	// Replay-only card tool (src/replay): never callable by agy.
	"agy",
	POLL_TOOL_NAME,
	ACTIVATE_SKILL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	CALL_TOOL_NAME,
]);

const DEFAULT_INPUT_SCHEMA: object = { type: "object", properties: {}, additionalProperties: true };

/** Serialize a tool's TypeBox/JSON schema safely for MCP exposure. */
export function serializeToolSchema(parameters?: object): object {
	if (!parameters) return DEFAULT_INPUT_SCHEMA;
	try {
		return JSON.parse(JSON.stringify(parameters)) as object;
	} catch {
		return DEFAULT_INPUT_SCHEMA;
	}
}

/** The bridge has one live HTTP endpoint. Catalog and dispatch must both use
 * the CURRENT Pi active set: /mcp and pi.setActiveTools() can change it mid-session.
 * A stale tools/call must not bypass a disabled Pi tool. */
export function bridgedPiTools(
	all: BridgeToolInfo[],
	active: readonly string[],
	mode: BridgeTools,
	hidden: ReadonlySet<string>,
	opts: { includeBuiltins?: boolean } = {},
): BridgeToolInfo[] {
	if (mode === "none") return [];
	const enabled = new Set(active);
	const includeBuiltins = opts.includeBuiltins === true;
	return all.filter((tool) =>
		enabled.has(tool.name) && !hidden.has(tool.name) &&
		// Never bridge the bridge's own tools.
		!BRIDGE_INTERNAL_TOOLS.has(tool.name) &&
		(mode === "codemode"
			// Codemode mode: pi's builtin codemode tool is the one builtin that
			// bridges (scripts reach the rest pi-side); the info/call pair covers
			// tools the engine should not call directly. Builtin MCP/discovery
			// tools run pi-side, so they ride the pair here too (#34).
			? tool.name === CODEMODE_TOOL_NAME || (!isCoreBuiltin(tool) && !PI_DEFAULT_TOOLS.has(tool.name))
			: mode === "mcp"
				? /pi-mcp-adapter/.test(tool.sourceInfo?.source ?? "") || isBuiltinMcp(tool)
				// Default "all" mode bridges Pi's extension and MCP/discovery tools
				// while letting agy run its own fast native file/shell tools (replayed
				// as real Pi cards via src/replay/). Bridging Pi's seven default
				// builtins triggers agy's blocking sir_flash_lite LLM safety monitor
				// on every single read/ls/grep/bash call (+0.7-1.4s serial overhead).
				// Opt back in via bridgeBuiltins / AGY_BRIDGE_BUILTINS=1.
				// Pi's codemode builtin rides along when active: it has no agy twin,
				// and one script batching N Pi tools costs one safety-monitor pass.
				: tool.name === CODEMODE_TOOL_NAME ||
					(includeBuiltins
						? !isCoreBuiltin(tool) || PI_DEFAULT_TOOLS.has(tool.name)
						: !isCoreBuiltin(tool) && !PI_DEFAULT_TOOLS.has(tool.name))),
	);
}

/** Split authorized bridge tools into always-loaded tools (Pi defaults and
 *  codemode) and proxied extension tools. Codemode is direct so agy calls it
 *  in one hop: proxying it through bridge_call_tool would hide its script
 *  grammar behind bridge_tool_info and add a round trip per script. */
export function partitionBridgeTools<T extends BridgeToolInfo>(tools: readonly T[]): { direct: T[]; proxied: T[] } {
	const direct: T[] = [];
	const proxied: T[] = [];
	for (const tool of tools) {
		if (PI_DEFAULT_TOOLS.has(tool.name) || tool.name === CODEMODE_TOOL_NAME) direct.push(tool);
		else proxied.push(tool);
	}
	return { direct, proxied };
}

/** Codemode-only catalog projection: pi's codemode tool is the one direct
 *  tool (its own description teaches the script grammar and pi executes the
 *  scripts with pi's tools injected), every other authorized tool rides the
 *  info/call pair so the engine never sees a wide direct catalog. */
export function codemodeCatalog<T extends BridgeToolInfo>(
	authorized: readonly T[],
): { direct: Array<{ name: string; description: string; inputSchema: object }>; proxied: T[] } {
	const cm = authorized.find((t) => t.name === CODEMODE_TOOL_NAME);
	const proxied = authorized.filter((t) => t.name !== CODEMODE_TOOL_NAME);
	const direct = cm
		? [{ name: cm.name, description: cm.description ?? cm.name, inputSchema: serializeToolSchema(cm.parameters) }]
		: [];
	return { direct, proxied };
}

/** True for plain JSON-like object maps (excludes null, arrays, and class instances). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Normalize bridge_tool_info input into a list of trimmed non-empty tool names.
 *  Accepts a canonical string array, a single string, or a raw MCP args object
 *  (`{ names?, name?, toolName? }`) where missing/empty `names` falls back to
 *  string `name` or `toolName`, and string `names` normalizes to `[names]`. */
export function normalizeBridgeToolInfoNames(raw: unknown): string[] {
	const fromValue = (value: unknown): string[] => {
		if (Array.isArray(value)) {
			return value.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim());
		}
		if (typeof value === "string") {
			const trimmed = value.trim();
			return trimmed.length > 0 ? [trimmed] : [];
		}
		return [];
	};
	if (Array.isArray(raw) || typeof raw === "string") return fromValue(raw);
	if (isPlainObject(raw)) {
		const fromNames = fromValue(raw.names);
		if (fromNames.length > 0) return fromNames;
		const fallback =
			typeof raw.name === "string" && raw.name.trim().length > 0
				? raw.name.trim()
				: typeof raw.toolName === "string" && raw.toolName.trim().length > 0
					? raw.toolName.trim()
					: "";
		return fallback ? [fallback] : [];
	}
	return [];
}

/** Build the bridge_tool_info MCP tool definition listing proxied extension tool names. */
export function bridgeToolInfoDef(proxied: readonly BridgeToolInfo[]): {
	name: string;
	description: string;
	inputSchema: object;
} {
	const cleaned = proxied.map((t) => t.name.replace(/[\r\n]+/g, " ").trim()).filter(Boolean);
	let namesText = "";
	let shown = 0;
	for (const n of cleaned) {
		const next = shown === 0 ? n : `${namesText}, ${n}`;
		if (next.length > MAX_DESC_NAMES_CHARS && shown > 0) break;
		namesText = next;
		shown++;
	}
	const remainder = cleaned.length - shown;
	const suffix = remainder > 0 ? `, ... (+${remainder} more; pass names: ["*"] to list all)` : "";
	return {
		name: TOOL_INFO_TOOL_NAME,
		description: `Inspect description and parameter schema for extension Pi tools before calling them via ${CALL_TOOL_NAME}. Pass { names: ["tool_name"] } (or { names: ["*"] } to list all). Note: ${CODEMODE_TOOL_NAME} is already a direct top-level pi-bridge tool and is not listed here. Available extension tools (${cleaned.length}): ${namesText}${suffix}`,
		inputSchema: {
			type: "object",
			properties: {
				names: {
					type: "array",
					items: { type: "string" },
					description: 'Exact Pi tool names to inspect, e.g. ["web_search"] (or ["*"] to list all available extension tools).',
				},
			},
			required: ["names"],
		},
	};
}

/** Build the bridge_call_tool MCP tool definition for invoking proxied extension tools. */
export function bridgeCallToolDef(): { name: string; description: string; inputSchema: object } {
	return {
		name: CALL_TOOL_NAME,
		description: `Invoke an extension Pi tool listed in ${TOOL_INFO_TOOL_NAME}. Inspect its schema with ${TOOL_INFO_TOOL_NAME} first, then pass { name: "tool_name", arguments_json: "{...}" } (JSON-stringified object; omit or "{}" if none).`,
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: 'Exact Pi tool name to invoke (e.g. "web_search").' },
				arguments_json: {
					type: "string",
					description: 'JSON-stringified object of tool arguments, e.g. \'{"query":"..."}\' (omit or "{}" if none).',
				},
			},
			required: ["name"],
		},
	};
}

/** Format full descriptions and schemas for requested Pi tools. */
export function formatBridgeToolInfo(
	authorized: readonly BridgeToolInfo[],
	rawNames: unknown,
	opts?: { directTools?: readonly BridgeToolInfo[] },
): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
	const names = normalizeBridgeToolInfoNames(rawNames);
	if (names.length === 0) {
		return {
			content: [{ type: "text", text: 'Error: names must be a non-empty array of tool names, e.g. { names: ["tool_name"] }' }],
			isError: true,
		};
	}
	if (names.includes("*")) {
		const list = authorized.map((t) => t.name).join(", ") || "(none)";
		return {
			content: [{ type: "text", text: `Available extension tools (${authorized.length}): ${list}` }],
			isError: false,
		};
	}
	const capped = names.slice(0, MAX_INFO_TOOLS_PER_CALL);
	const byName = new Map(authorized.map((t) => [t.name, t]));
	const directByName = opts?.directTools ? new Map(opts.directTools.map((t) => [t.name, t])) : null;
	const sections: string[] = [];
	const missing: string[] = [];
	for (const name of capped) {
		const tool = byName.get(name);
		if (tool) {
			sections.push(
				`### ${tool.name}\n${tool.description ?? tool.name}\n\nParameters schema:\n${JSON.stringify(serializeToolSchema(tool.parameters), null, 2)}`,
			);
			continue;
		}
		if (directByName?.has(name)) {
			sections.push(
				`Hint: "${name}" is already exposed directly as a top-level pi-bridge MCP tool and is not listed in ${TOOL_INFO_TOOL_NAME}. Call "${name}" directly instead of using ${CALL_TOOL_NAME}.`,
			);
			continue;
		}
		if (!directByName && name === CODEMODE_TOOL_NAME) {
			sections.push(
				`Hint: "${CODEMODE_TOOL_NAME}" is already exposed directly as a top-level pi-bridge MCP tool (when active) and is not listed in ${TOOL_INFO_TOOL_NAME}. Call "${CODEMODE_TOOL_NAME}" directly instead of using ${CALL_TOOL_NAME}.`,
			);
			continue;
		}
		missing.push(name);
	}
	if (missing.length > 0) sections.push(`Unknown or inactive tools: ${missing.join(", ")}`);
	if (names.length > MAX_INFO_TOOLS_PER_CALL) {
		sections.push(`Note: truncated to first ${MAX_INFO_TOOLS_PER_CALL} requested tools (${names.length} requested).`);
	}
	return {
		content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
		isError: missing.length === capped.length,
	};
}

/** Validate and parse a bridge_call_tool payload against currently authorized Pi tools. */
export function parseBridgeCallRequest(
	raw: Record<string, unknown>,
	authorized: readonly BridgeToolInfo[],
): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; error: string } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name) return { ok: false, error: "Error: name must be a non-empty string" };
	if (BRIDGE_INTERNAL_TOOLS.has(name) || !authorized.some((t) => t.name === name)) {
		return { ok: false, error: `Pi tool ${name} is not active or not exposed to Antigravity` };
	}
	const [field, rawArgs]: [string, unknown] =
		raw.arguments_json !== undefined
			? ["arguments_json", raw.arguments_json]
			: raw.arguments !== undefined
				? ["arguments", raw.arguments]
				: raw.args !== undefined
					? ["args", raw.args]
					: ["arguments_json", undefined];
	if (rawArgs === undefined || rawArgs === null || rawArgs === "") {
		return { ok: true, name, args: {} };
	}
	if (isPlainObject(rawArgs)) {
		return { ok: true, name, args: rawArgs };
	}
	if (typeof rawArgs !== "string") {
		return { ok: false, error: `Error: ${field} must be a JSON object or stringified JSON object` };
	}
	try {
		const parsed = JSON.parse(rawArgs) as unknown;
		if (!isPlainObject(parsed)) {
			return { ok: false, error: `Error: ${field} must decode to a JSON object` };
		}
		return { ok: true, name, args: parsed };
	} catch (err) {
		return { ok: false, error: `Error: invalid ${field} (${err instanceof Error ? err.message : String(err)})` };
	}
}
