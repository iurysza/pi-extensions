import { describe, expect, it } from "vitest";
import {
	bridgeCallToolDef,
	bridgeToolInfoDef,
	bridgedPiTools,
	codemodeCatalog,
	formatBridgeToolInfo,
	normalizeBridgeToolInfoNames,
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
		expect(formatBridgeToolInfo(tools, "").isError).toBe(true);
		expect(formatBridgeToolInfo(tools, 42).isError).toBe(true);
		expect(formatBridgeToolInfo(tools, {}).isError).toBe(true);
		expect(formatBridgeToolInfo(tools, ["missing_a", "missing_b"]).isError).toBe(true);

		const singleString = formatBridgeToolInfo(tools, "ext_tool_0");
		expect(singleString.isError).toBe(false);
		expect(singleString.content[0].text).toContain("### ext_tool_0");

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
		// bridge_tool_info lists only the proxied tools, never codemode, and notes that codemode is direct.
		const infoDesc = bridgeToolInfoDef(proxied).description;
		const listedSegment = infoDesc.slice(infoDesc.indexOf("Available extension tools"));
		expect(listedSegment).not.toContain("codemode");
		expect(infoDesc).toContain('Pass { names: ["tool_name"] }');
		expect(infoDesc).toContain("codemode is already a direct top-level pi-bridge tool and is not listed here");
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

describe("bridge ergonomics: explicit descriptions and forgiving request normalization", () => {
	const proxied = [
		{
			name: "plannotator_inbox",
			description: "Read or write Plannotator Inbox threads",
			parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
		},
		{
			name: "web_search",
			description: "Search the web",
			parameters: { type: "object", properties: { query: { type: "string" } } },
		},
	];
	const directWithCodemode = [{ name: "codemode", description: "Run JS scripts" }];

	it("tightens bridge_tool_info and bridge_call_tool descriptions with exact call shapes", () => {
		const infoDef = bridgeToolInfoDef(proxied);
		expect(infoDef.description).toContain('Pass { names: ["tool_name"] }');
		expect(infoDef.description).toContain("codemode is already a direct top-level pi-bridge tool and is not listed here");

		const callDef = bridgeCallToolDef();
		expect(callDef.description).toContain('pass { name: "tool_name", arguments_json: "{...}" } (JSON-stringified object');
	});

	it("normalizes bridge_tool_info names from canonical arrays, strings, and name/toolName aliases", () => {
		expect(normalizeBridgeToolInfoNames(["plannotator_inbox"])).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames("plannotator_inbox")).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ names: ["plannotator_inbox"] })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ names: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ name: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ toolName: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ names: [], name: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ names: [], toolName: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);
		expect(normalizeBridgeToolInfoNames({ names: ["  web_search  "], name: "plannotator_inbox" })).toEqual(["web_search"]);
		expect(normalizeBridgeToolInfoNames({ name: "  web_search  ", toolName: "plannotator_inbox" })).toEqual(["web_search"]);
		expect(normalizeBridgeToolInfoNames({ name: "   ", toolName: "plannotator_inbox" })).toEqual(["plannotator_inbox"]);

		// Reject empty or non-string alias inputs cleanly.
		expect(normalizeBridgeToolInfoNames([])).toEqual([]);
		expect(normalizeBridgeToolInfoNames("")).toEqual([]);
		expect(normalizeBridgeToolInfoNames("   ")).toEqual([]);
		expect(normalizeBridgeToolInfoNames({})).toEqual([]);
		expect(normalizeBridgeToolInfoNames({ names: [] })).toEqual([]);
		expect(normalizeBridgeToolInfoNames({ name: ["plannotator_inbox"] })).toEqual([]);
		expect(normalizeBridgeToolInfoNames({ toolName: 123 })).toEqual([]);
		expect(normalizeBridgeToolInfoNames(null)).toEqual([]);
		expect(normalizeBridgeToolInfoNames(undefined)).toEqual([]);
		expect(normalizeBridgeToolInfoNames(new Date())).toEqual([]);

		for (const input of [
			{ names: ["plannotator_inbox"] },
			{ names: "plannotator_inbox" },
			{ name: "plannotator_inbox" },
			{ toolName: "plannotator_inbox" },
			{ names: [], toolName: "plannotator_inbox" },
		]) {
			const res = formatBridgeToolInfo(proxied, input);
			expect(res.isError).toBe(false);
			expect(res.content[0].text).toContain("### plannotator_inbox");
			expect(res.content[0].text).toContain('"action"');
		}

		// Wildcard works via normalized shapes too, listing only authorized proxied tools.
		for (const wildcardInput of [{ names: "*" }, { name: "*" }, { toolName: "*" }]) {
			const res = formatBridgeToolInfo(proxied, wildcardInput);
			expect(res.isError).toBe(false);
			expect(res.content[0].text).toContain("Available extension tools (2): plannotator_inbox, web_search");
		}
	});

	it("preserves strict allowlist on normalized bridge_tool_info requests", () => {
		for (const badInput of [
			{ name: "bridge_call_tool" },
			{ toolName: "AskAntigravity" },
			{ toolName: "disabled_tool" },
			{ names: "secret_tool" },
		]) {
			const res = formatBridgeToolInfo(proxied, badInput, { directTools: directWithCodemode });
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toContain("Unknown or inactive tools:");
		}
	});

	it("returns a helpful direct-tool hint when codemode is requested in bridge_tool_info", () => {
		// Default (without directTools) gives a direct top-level hint for codemode.
		const bare = formatBridgeToolInfo(proxied, ["codemode"]);
		expect(bare.isError).toBe(false);
		expect(bare.content[0].text).toContain("codemode");
		expect(bare.content[0].text).toContain("top-level pi-bridge MCP tool");
		expect(bare.content[0].text).not.toContain("Unknown or inactive tools");

		// Alias input { toolName: "codemode" } with live directTools containing codemode.
		const activeDirect = formatBridgeToolInfo(proxied, { toolName: "codemode" }, { directTools: directWithCodemode });
		expect(activeDirect.isError).toBe(false);
		expect(activeDirect.content[0].text).toContain('Call "codemode" directly');

		// Mixed request returns both proxied schema and codemode hint.
		const mixed = formatBridgeToolInfo(proxied, ["codemode", "web_search"], { directTools: directWithCodemode });
		expect(mixed.isError).toBe(false);
		expect(mixed.content[0].text).toContain('Call "codemode" directly');
		expect(mixed.content[0].text).toContain("### web_search");

		// When directTools is explicitly provided and codemode is NOT active, preserve strict inactive error.
		const inactiveCodemode = formatBridgeToolInfo(proxied, ["codemode"], { directTools: [] });
		expect(inactiveCodemode.isError).toBe(true);
		expect(inactiveCodemode.content[0].text).toContain("Unknown or inactive tools: codemode");
	});

	it("accepts arguments and args aliases in parseBridgeCallRequest while preserving strict validation and authorization", () => {
		// Normalized plain objects via `arguments` and `args`.
		expect(
			parseBridgeCallRequest({ name: "plannotator_inbox", arguments: { action: "read_thread" } }, proxied),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "read_thread" },
		});
		expect(
			parseBridgeCallRequest({ name: "plannotator_inbox", args: { action: "read_thread" } }, proxied),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "read_thread" },
		});

		// Normalized JSON strings via `arguments` and `args`.
		expect(
			parseBridgeCallRequest({ name: "plannotator_inbox", arguments: '{"action":"read_thread"}' }, proxied),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "read_thread" },
		});
		expect(
			parseBridgeCallRequest({ name: "plannotator_inbox", args: '{"action":"read_thread"}' }, proxied),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "read_thread" },
		});

		// Empty / null aliases yield empty object.
		expect(parseBridgeCallRequest({ name: "plannotator_inbox", arguments: null }, proxied)).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: {},
		});
		expect(parseBridgeCallRequest({ name: "plannotator_inbox", args: "" }, proxied)).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: {},
		});

		// Precedence: canonical arguments_json wins over arguments/args (and invalid arguments_json is not bypassed).
		expect(
			parseBridgeCallRequest(
				{ name: "plannotator_inbox", arguments_json: '{"action":"from_json"}', arguments: { action: "from_obj" } },
				proxied,
			),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "from_json" },
		});
		expect(
			parseBridgeCallRequest(
				{ name: "plannotator_inbox", arguments_json: "{bad", arguments: { action: "from_obj" } },
				proxied,
			).ok,
		).toBe(false);
		expect(
			parseBridgeCallRequest(
				{ name: "plannotator_inbox", arguments: { action: "from_arguments" }, args: { action: "from_args" } },
				proxied,
			),
		).toEqual({
			ok: true,
			name: "plannotator_inbox",
			args: { action: "from_arguments" },
		});

		// Strict object-only validation applies identically to arguments and args.
		for (const badPayload of [
			{ name: "plannotator_inbox", arguments: [1, 2] },
			{ name: "plannotator_inbox", arguments: "[1,2]" },
			{ name: "plannotator_inbox", arguments: "null" },
			{ name: "plannotator_inbox", arguments: 42 },
			{ name: "plannotator_inbox", arguments: "{bad" },
			{ name: "plannotator_inbox", arguments: new Date() },
			{ name: "plannotator_inbox", arguments_json: new Date() },
			{ name: "plannotator_inbox", args: [1] },
			{ name: "plannotator_inbox", args: '"str"' },
			{ name: "plannotator_inbox", args: true },
			{ name: "plannotator_inbox", args: "{bad" },
		]) {
			expect(parseBridgeCallRequest(badPayload, proxied).ok).toBe(false);
		}

		// Strict authorization & internal-tool smuggling guard still apply with normalized args.
		for (const forbidden of [
			{ name: "bridge_call_tool", arguments: { name: "web_search" } },
			{ name: "bridge_tool_info", args: { names: ["*"] } },
			{ name: "AskAntigravity", arguments: {} },
			{ name: "agy", arguments: {} },
			{ name: "exec_command", arguments: { cmd: "ls" } },
			{ name: "", arguments: {} },
		]) {
			expect(parseBridgeCallRequest(forbidden, proxied).ok).toBe(false);
		}
	});
});
