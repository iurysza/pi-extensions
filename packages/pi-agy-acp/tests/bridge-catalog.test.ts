import { describe, expect, it } from "vitest";
import {
	bridgeCallToolDef,
	bridgeToolInfoDef,
	bridgedPiTools,
	codemodeCatalog,
	formatBridgeToolInfo,
	parseBridgeCallRequest,
	partitionBridgeTools,
	serializeToolSchema,
} from "../src/bridge-catalog.js";

const all = [
	{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
	{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
	{ name: "read", sourceInfo: { source: "builtin" } },
	{ name: "AskAntigravity", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bridge_tool_info", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bridge_call_tool", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bash", sourceInfo: { source: "builtin" } },
];

describe("live Pi bridge catalog", () => {
	it("uses the active set, not the registered set (default excludes Pi 7 builtins so agy uses native tools)", () => {
		expect(bridgedPiTools(all, ["read", "web_search"], "all", new Set()).map((t) => t.name)).toEqual(["web_search"]);
		expect(bridgedPiTools(all, ["read", "web_search"], "all", new Set(), { includeBuiltins: true }).map((t) => t.name)).toEqual(["web_search", "read"]);
		expect(bridgedPiTools(all, ["mcp:files"], "all", new Set()).map((t) => t.name)).toEqual(["mcp:files"]);
	});
	it("supports session-only hide, MCP-only mode, and bridge-off", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set(["web_search"])).map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "all", new Set(["web_search"]), { includeBuiltins: true }).map((t) => t.name)).toEqual(["mcp:files", "read", "bash"]);
		expect(bridgedPiTools(all, active, "mcp", new Set()).map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "none", new Set()).map((t) => t.name)).toEqual([]);
	});
	it("'all' keeps Pi's 7 builtins out by default and admits them when includeBuiltins is true", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(bridgedPiTools(all, active, "all", new Set(), { includeBuiltins: true }).map((t) => t.name)).toEqual(["web_search", "mcp:files", "read", "bash"]);
	});
	it("admission is limited to the default builtins plus an active codemode", () => {
		const active = all.map((tool) => tool.name);
		const withCm = [...all, { name: "codemode", sourceInfo: { source: "builtin" } }];
		const allActive = [...active, "codemode"];
		expect(bridgedPiTools(withCm, allActive, "all", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files", "codemode"]);
		expect(bridgedPiTools(withCm, allActive, "all", new Set(), { includeBuiltins: true }).map((t) => t.name)).toEqual(["web_search", "mcp:files", "read", "bash", "codemode"]);
		// Registered but inactive (pi's default): stays out.
		expect(bridgedPiTools(withCm, active, "all", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(bridgedPiTools(withCm, allActive, "codemode", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files", "codemode"]);
	});
	it("non-'all' modes keep the current catalog shape", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "none", new Set()).map((t) => t.name)).toEqual([]);
		expect(bridgedPiTools(all, active, "mcp", new Set()).map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "codemode", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
	});
});

describe("hybrid partition and proxy helpers", () => {
	it("keeps only Pi default tool names in direct and moves all extension tools to proxied", () => {
		const tools = [
			{ name: "read", description: "Read file" },
			{ name: "edit", description: "Edit file" },
			{ name: "write", description: "Write file" },
			{ name: "bash", description: "Run bash" },
			{ name: "grep", description: "Grep" },
			{ name: "find", description: "Find" },
			{ name: "ls", description: "List" },
			{ name: "git_commit", description: "Commit", parameters: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] } },
			{ name: "AskClaude", description: "Ask Claude" },
		];
		const { direct, proxied } = partitionBridgeTools(tools);
		expect(direct.map((t) => t.name)).toEqual(["read", "edit", "write", "bash", "grep", "find", "ls"]);
		expect(proxied.map((t) => t.name)).toEqual(["git_commit", "AskClaude"]);
	});

	it("formats requested tool schemas and reports missing or inactive names", () => {
		const tools = [
			{ name: "git_commit", description: "Commit staged changes", parameters: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] } },
		];
		const res = formatBridgeToolInfo(tools, ["git_commit", "AskClaude"]);
		expect(res.isError).toBe(false);
		expect(res.content[0].text).toContain("git_commit");
		expect(res.content[0].text).toContain("Commit staged changes");
		expect(res.content[0].text).toContain('"subject"');
		expect(res.content[0].text).toContain("Unknown or inactive tools: AskClaude");
	});

	it("validates bridge_call_tool requests against active authorized tools and JSON object args", () => {
		const authorized = [{ name: "git_commit" }, { name: "AskClaude" }];

		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: '{"subject":"fix: bug"}' }, authorized)).toEqual({
			ok: true,
			name: "git_commit",
			args: { subject: "fix: bug" },
		});
		expect(parseBridgeCallRequest({ name: "AskClaude" }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});

		const badJson = parseBridgeCallRequest({ name: "git_commit", arguments_json: "{bad" }, authorized);
		expect(badJson.ok).toBe(false);

		const arrayArgs = parseBridgeCallRequest({ name: "git_commit", arguments_json: "[1,2]" }, authorized);
		expect(arrayArgs.ok).toBe(false);

		const inactive = parseBridgeCallRequest({ name: "exec_command", arguments_json: "{}" }, authorized);
		expect(inactive.ok).toBe(false);

		const internal = parseBridgeCallRequest({ name: "bridge_call_tool", arguments_json: "{}" }, authorized);
		expect(internal.ok).toBe(false);

		expect(parseBridgeCallRequest({ name: "  AskClaude  ", arguments_json: "" }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});
		expect(parseBridgeCallRequest({ name: "AskClaude", arguments_json: null }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: { subject: "obj" } }, authorized)).toEqual({
			ok: true,
			name: "git_commit",
			args: { subject: "obj" },
		});
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: 42 }, authorized).ok).toBe(false);
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: "null" }, authorized).ok).toBe(false);
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: "1" }, authorized).ok).toBe(false);
	});

	it("handles formatBridgeToolInfo edge cases, wildcard listing, and per-call cap", () => {
		const tools = Array.from({ length: 25 }, (_, i) => ({
			name: `ext_tool_${i}`,
			description: `Tool ${i}`,
		}));

		expect(formatBridgeToolInfo(tools, []).isError).toBe(true);
		expect(formatBridgeToolInfo(tools, "ext_tool_0").isError).toBe(true);
		expect(formatBridgeToolInfo(tools, ["missing_a", "missing_b"]).isError).toBe(true);

		const wildcard = formatBridgeToolInfo(tools, ["*"]);
		expect(wildcard.isError).toBe(false);
		expect(wildcard.content[0].text).toContain("Available extension tools (25):");
		expect(wildcard.content[0].text).toContain("ext_tool_24");

		const capped = formatBridgeToolInfo(tools, tools.map((t) => t.name));
		expect(capped.isError).toBe(false);
		expect(capped.content[0].text).toContain("ext_tool_19");
		expect(capped.content[0].text).not.toContain("### ext_tool_20");
		expect(capped.content[0].text).toContain("truncated to first 20");
	});

	it("caps bridgeToolInfoDef description for huge catalogs, strips newlines, and falls back on circular schemas", () => {
		const circular: Record<string, unknown> = { type: "object" };
		circular.self = circular;
		expect(serializeToolSchema(circular)).toEqual({ type: "object", properties: {}, additionalProperties: true });

		const huge = Array.from({ length: 250 }, (_, i) => ({ name: `very_long_extension_tool_name_${i}\n` }));
		const infoDef = bridgeToolInfoDef(huge);
		expect(infoDef.description.length).toBeLessThan(4500);
		expect(infoDef.description).not.toContain("\n");
		expect(infoDef.description).toContain('pass names: ["*"] to list all');
		expect(bridgeCallToolDef().name).toBe("bridge_call_tool");
	});

	it("integrates bridgedPiTools with partitionBridgeTools for builtin vs extension-overridden defaults", () => {
		const catalog = [
			{ name: "bash", sourceInfo: { source: "builtin" } },
			{ name: "read", sourceInfo: { source: "extension" } },
			{ name: "git_commit", sourceInfo: { source: "extension" } },
		];
		// Default excludes both builtin and extension-overridden default names (e.g. tool-presentation).
		const defaultAuth = bridgedPiTools(catalog, ["bash", "read", "git_commit"], "all", new Set());
		expect(defaultAuth.map((t) => t.name)).toEqual(["git_commit"]);
		// Opt-in includeBuiltins declares them directly.
		const authorized = bridgedPiTools(catalog, ["bash", "read", "git_commit"], "all", new Set(), { includeBuiltins: true });
		const { direct, proxied } = partitionBridgeTools(authorized);
		expect(direct.map((t) => t.name)).toEqual(["bash", "read"]);
		expect(proxied.map((t) => t.name)).toEqual(["git_commit"]);
	});
});

describe("codemode catalog mode", () => {
	const allWithCm = [{ name: "codemode", sourceInfo: { source: "builtin" } }, ...all];
	const active = allWithCm.map((tool) => tool.name);

	it("bridges codemode plus extension tools, nothing builtin besides codemode", () => {
		expect(bridgedPiTools(allWithCm, active, "codemode", new Set()).map((t) => t.name)).toEqual([
			"codemode",
			"web_search",
			"mcp:files",
		]);
	});

	it("still respects the active set, hiding, and bridge-off", () => {
		expect(bridgedPiTools(allWithCm, ["codemode"], "codemode", new Set()).map((t) => t.name)).toEqual(["codemode"]);
		expect(bridgedPiTools(allWithCm, active, "codemode", new Set(["codemode"])).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(bridgedPiTools(allWithCm, active, "none", new Set()).map((t) => t.name)).toEqual([]);
	});

	it("all mode admits an active codemode and default builtins only when includeBuiltins is true", () => {
		expect(bridgedPiTools(allWithCm, active, "all", new Set()).map((t) => t.name)).toEqual(["codemode", "web_search", "mcp:files"]);
		expect(bridgedPiTools(allWithCm, active, "all", new Set(), { includeBuiltins: true }).map((t) => t.name)).toEqual(["codemode", "web_search", "mcp:files", "read", "bash"]);
		// Hidden for the session or inactive in pi: out, like any other tool.
		expect(bridgedPiTools(allWithCm, active, "all", new Set(["codemode"])).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(bridgedPiTools(allWithCm, active.filter((n) => n !== "codemode"), "all", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
	});

	it("all mode projects codemode DIRECT next to the proxied info/call pair", () => {
		const authorized = bridgedPiTools(allWithCm, active, "all", new Set());
		const { direct, proxied } = partitionBridgeTools(authorized);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(proxied.map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		// bridge_tool_info lists only the proxied tools, never codemode.
		expect(bridgeToolInfoDef(proxied).description).not.toContain("codemode");
		// A direct tools/call by name passes the same authorization guard.
		expect(authorized.some((t) => t.name === "codemode")).toBe(true);
	});

	it("codemode mode is unchanged: codemode direct, Pi defaults and extensions proxied", () => {
		const authorized = bridgedPiTools(allWithCm, active, "codemode", new Set());
		const { direct, proxied } = codemodeCatalog(authorized);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(proxied.map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(authorized.map((t) => t.name)).not.toContain("read");
	});
});

describe("codemodeCatalog projection", () => {
	it("projects codemode direct and everything else proxied", () => {
		const authorized = [
			{ name: "codemode", description: "Run scripts.", parameters: { type: "object", properties: { code: { type: "string" } } } },
			{ name: "subagent", description: "Delegate.", parameters: { type: "object" } },
			{ name: "read", description: "Read files.", parameters: { type: "object" } },
		];
		const { direct, proxied } = codemodeCatalog(authorized);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(direct[0]?.description).toBe("Run scripts.");
		expect(direct[0]?.inputSchema).toEqual({ type: "object", properties: { code: { type: "string" } } });
		expect(proxied.map((t) => t.name)).toEqual(["subagent", "read"]);
	});

	it("falls back to an info/call-only catalog when codemode is not active", () => {
		const authorized = [{ name: "subagent", description: "Delegate." }];
		const { direct, proxied } = codemodeCatalog(authorized);
		expect(direct).toEqual([]);
		expect(proxied.map((t) => t.name)).toEqual(["subagent"]);
	});
});

describe("pi 1.x builtin MCP and tool_search admission (issue #34)", () => {
	const mcpTool = (name: string, path = "builtin:mcp") => ({ name, sourceInfo: { source: "builtin", path } });
	const tools = [
		mcpTool("mcp__srv__tool"),
		mcpTool("list_mcp_resources"),
		mcpTool("read_mcp_resource"),
		mcpTool("tool_search", "builtin:tool-search"),
		{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
		{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "powershell", sourceInfo: { source: "builtin", path: "builtin:powershell" } },
		{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
	];
	const active = tools.map((tool) => tool.name);
	const names = (result: Array<{ name: string }>) => result.map((t) => t.name);

	it("admits builtin MCP and discovery tools in all mode", () => {
		// Builtin MCP/discovery tools run pi-side and ride the proxied pair;
		// the seven default builtins are opt-in (includeBuiltins).
		// An active codemode rides along (declared direct, see partitionBridgeTools).
		expect(names(bridgedPiTools(tools, active, "all", new Set()))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "codemode",
		]);
		expect(names(bridgedPiTools(tools, active, "all", new Set(), { includeBuiltins: true }))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "read", "bash", "codemode",
		]);
	});

	it("keeps core non-default builtins out of all mode but admits an active codemode", () => {
		const result = names(bridgedPiTools(tools, active, "all", new Set()));
		expect(result).not.toContain("powershell");
		expect(result).toContain("codemode");
		expect(names(bridgedPiTools(tools, active.filter((n) => n !== "codemode"), "all", new Set()))).not.toContain("codemode");
	});

	it("admits builtin MCP and discovery tools in mcp mode alongside the adapter", () => {
		const withAdapter = [
			...tools,
			{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
		];
		const allActive = [...active, "mcp:files"];
		expect(names(bridgedPiTools(withAdapter, allActive, "mcp", new Set()))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "mcp:files",
		]);
	});

	it("matches the allowlist exactly: near-miss paths and foreign sources stay out", () => {
		const tricky = [
			mcpTool("mcp__a", "builtin:mcp2"),
			mcpTool("mcp__b", "builtin:mcp-evil"),
			{ name: "mcp__c", sourceInfo: { source: "local", path: "builtin:mcp" } },
			{ name: "mcp__d", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
		];
		const activeTricky = tricky.map((tool) => tool.name);
		expect(names(bridgedPiTools(tricky, activeTricky, "mcp", new Set()))).toEqual(["mcp__d"]);
	});

	it("the deny gates still bind over the allowlist", () => {
		// Inactive.
		expect(names(bridgedPiTools(tools, ["read"], "all", new Set()))).toEqual([]);
		expect(names(bridgedPiTools(tools, ["read"], "all", new Set(), { includeBuiltins: true }))).toEqual(["read"]);
		// Hidden.
		expect(names(bridgedPiTools(tools, active, "all", new Set(["tool_search"])))).not.toContain("tool_search");
		// Bridge-off.
		expect(bridgedPiTools(tools, active, "none", new Set())).toEqual([]);
		// A builtin:mcp source cannot smuggle in a bridge-internal name.
		const smuggled = [...tools, mcpTool("bridge_call_tool")];
		expect(names(bridgedPiTools(smuggled, [...active, "bridge_call_tool"], "all", new Set()))).not.toContain("bridge_call_tool");
	});

	it("follows the live active set", () => {
		const before = active.filter((n) => n !== "mcp__srv__tool");
		expect(bridgedPiTools(tools, before, "all", new Set()).map((t) => t.name)).not.toContain("mcp__srv__tool");
		const after = bridgedPiTools(tools, active, "all", new Set());
		expect(after.map((t) => t.name)).toContain("mcp__srv__tool");
		// Dispatch authorization reads the same live catalog.
		const parsed = parseBridgeCallRequest({ name: "mcp__srv__tool" }, after);
		expect(parsed).toEqual({ ok: true, name: "mcp__srv__tool", args: {} });
		expect(parseBridgeCallRequest({ name: "mcp__other" }, after).ok).toBe(false);
	});

	it("routes builtin MCP tools to the proxied pair, never direct", () => {
		const { direct, proxied } = partitionBridgeTools(bridgedPiTools(tools, active, "all", new Set(), { includeBuiltins: true }));
		expect(direct.map((t) => t.name)).toEqual(["read", "bash", "codemode"]);
		expect(proxied.map((t) => t.name)).toEqual(["mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search"]);
	});

	it("admits builtin MCP tools in codemode mode too (the info/call pair carries them)", () => {
		const bridged = bridgedPiTools(tools, active, "codemode", new Set());
		expect(names(bridged)).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "codemode",
		]);
		// The projection listTools serves: codemode direct, everything else proxied.
		const { direct, proxied } = codemodeCatalog(bridged);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(proxied.map((t) => t.name)).toEqual(["mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search"]);
	});

	it("pi builds without a sourceInfo path still classify builtins by source", () => {
		const legacy = [{ name: "git_commit" }, { name: "read", sourceInfo: { source: "builtin" } }];
		const legacyActive = legacy.map((tool) => tool.name);
		expect(names(bridgedPiTools(legacy, legacyActive, "all", new Set()))).toEqual(["git_commit"]);
		expect(names(bridgedPiTools(legacy, legacyActive, "all", new Set(), { includeBuiltins: true }))).toEqual(["git_commit", "read"]);
		expect(names(bridgedPiTools(legacy, legacyActive, "mcp", new Set()))).toEqual([]);
	});
});
