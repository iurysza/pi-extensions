// Human readable names for agents, read by every surface that mentions one (chat, tool cards, incoming
// message cards). A human readable name is what the Herdr sidebar shows for an address: "Agent Infra Lead"
// for t2zw. agent-links fills the Herdr map from `hc`; tidy fills the Pi subagent map from tool events.
// Renderers only read these maps, so a render never waits on I/O. Outside Herdr the Herdr map stays empty
// and every mention falls back to the bare address.
//
// The store lives on globalThis under a Symbol.for key because extensions are bundled separately
// (scripts/build-bundles.mjs) and would otherwise each get their own copy of this module.
const KEY = Symbol.for("pi-ext.agent-names");
type Store = { herdr: ReadonlyMap<string, string>; subagents: Map<string, string> };
const store = (): Store => ((globalThis as Record<symbol, unknown>)[KEY] ??= { herdr: new Map(), subagents: new Map() }) as Store;

/** Replaces the Herdr address -> human readable name map. */
export function setAgentNames(map: ReadonlyMap<string, string>): void {
	store().herdr = map;
}

/** Human readable name of a Herdr address, or undefined when it has none (or we are outside Herdr). */
export function agentName(address: unknown): string | undefined {
	return typeof address === "string" ? store().herdr.get(address.trim()) : undefined;
}

/**
 * `@Name (t2zw)` for a Herdr address. A name the caller already has (the `<hc from="t2zw Name">`
 * attribute, `hc send` JSON) wins over the map; with neither, `@t2zw`.
 */
export function agentLabel(address: unknown, known?: unknown): string {
	const addr = String(address ?? "").trim();
	const given = typeof known === "string" && known.trim() !== addr ? known.trim() : "";
	const name = given || agentName(addr) || "";
	return name && addr ? `@${name} (${addr})` : `@${name || addr}`;
}

const UUID = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** First 8 hex digits of a Pi subagent id; anything else (a `#name` handle) unchanged. */
export const shortAgentId = (id: unknown): string => String(id ?? "").trim().replace(UUID, "$1");

/** Pi subagents: the name (or type) an agent was launched with, keyed by its id. */
export function rememberSubagent(id: unknown, name: unknown): void {
	if (typeof id === "string" && id.trim() && typeof name === "string" && name.trim()) store().subagents.set(id.trim(), name.trim());
}
export function subagentName(id: unknown): string | undefined {
	return typeof id === "string" ? store().subagents.get(id.trim()) : undefined;
}
export function clearSubagents(): void {
	store().subagents.clear();
}

/** `@auth-audit (0a1b2c3d)` for a launched subagent, `@0a1b2c3d` when unknown, `@auth-audit` for a handle. */
export function subagentLabel(id: unknown): string {
	const short = shortAgentId(id);
	const name = subagentName(id);
	return name && name !== short ? `@${name} (${short})` : `@${short}`;
}

/** The launch name the `Agent` tool records: its `name`, else its type. */
export const launchName = (args: unknown): string | undefined => {
	const a = (args ?? {}) as { name?: unknown; subagent_type?: unknown };
	const v = typeof a.name === "string" && a.name.trim() ? a.name : a.subagent_type;
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

type BranchEntry = { type?: string; message?: { role?: string; content?: unknown; toolCallId?: unknown; toolName?: unknown; details?: unknown } };
/**
 * Rebuilds subagent names from a session branch (resume, /tree): each `Agent` tool call's arguments
 * paired with its result's `details.agentId`.
 */
export function rememberSubagentsFrom(entries: readonly BranchEntry[]): void {
	const launches = new Map<string, unknown>();
	for (const entry of entries) {
		const m = entry?.type === "message" ? entry.message : undefined;
		if (!m) continue;
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const c of m.content as { type?: string; name?: string; id?: string; arguments?: unknown }[]) {
				if (c?.type === "toolCall" && c.name === "Agent" && typeof c.id === "string") launches.set(c.id, c.arguments);
			}
		} else if (m.role === "toolResult" && typeof m.toolCallId === "string" && launches.has(m.toolCallId)) {
			rememberSubagent((m.details as { agentId?: unknown } | undefined)?.agentId, launchName(launches.get(m.toolCallId)));
		}
	}
}
